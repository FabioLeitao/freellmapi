import { afterEach, beforeEach, describe, expect, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { initServerLogs, resetServerLogsForTest } from '../../lib/server-logs.js';
import { clearAllCooldowns, setCooldown } from '../../services/ratelimit.js';
import { setMonthlyBudgetCaps } from '../../services/key-budget.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { pendente } from '../helpers/pendente.js';
import { stubPublicDns } from '../helpers/dns.js';

// Black-box acceptance for M1.4 (#27): a 429 on embeddings, media and fusion
// must carry a distinct cause in the response and in the operator's log.
// Preparation uses the same seams as the existing route suites (in-memory DB,
// synthetic keys, cooldown/budget caps, simulated provider fetch); every
// assertion is on what an HTTP client or the dashboard log endpoint sees.
// No request here can reach a real provider.

interface Reply {
  status: number;
  body: any;
  text: string;
  headers: Record<string, string | null>;
}

interface LogEntry {
  level?: string;
  source?: string;
  event?: string;
  requestId?: string;
  message?: string;
}

const realFetch = globalThis.fetch;

async function request(
  app: Express,
  path: string,
  body?: unknown,
  token?: string,
  extraHeaders: Record<string, string> = {},
): Promise<Reply> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* SSE or non-JSON */ }
    return {
      status: res.status,
      body: json,
      text,
      headers: {
        cause: res.headers.get('x-block-cause'),
        retryAfter: res.headers.get('retry-after'),
      },
    };
  } finally {
    server.close();
  }
}

function fresh() {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  // Cooldown map and log ring live in modules and survive initDb.
  clearAllCooldowns();
  resetServerLogsForTest();
  initServerLogs();
  const app = createApp();
  return { app, token: getUnifiedApiKey(), dashToken: mintDashboardToken('qa-m1-4@example.com') };
}

/** The operator's view of the log, read only through the dashboard endpoint. */
async function routeBlocks(app: Express, dashToken: string): Promise<LogEntry[]> {
  const res = await request(app, '/api/logs?event=route_blocked', undefined, dashToken);
  if (res.status !== 200) throw new Error(`GET /api/logs responded ${res.status}`);
  const entries = Array.isArray(res.body?.entries) ? res.body.entries : [];
  return entries.filter((entry: LogEntry) => entry?.event === 'route_blocked');
}

function addEmbeddingProvider(label: string): number {
  const enc = encrypt('synthetic-m1-4-embed-key');
  const keyId = Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', ?, ?, ?, ?, 'healthy', 1, 'http://embeddings.test/v1')
  `).run(label, enc.encrypted, enc.iv, enc.authTag).lastInsertRowid);
  getDb().prepare(`
    INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
    VALUES ('m14-embed', 'custom', 'm14-embed', 'M14 embed', 2, 1, 1, '', ?)
  `).run(keyId);
  return keyId;
}

function addImageProvider(): number {
  const enc = encrypt('synthetic-m1-4-image-key');
  const keyId = Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('nvidia', 'm14-image', ?, ?, ?, 'healthy', 1)
  `).run(enc.encrypted, enc.iv, enc.authTag).lastInsertRowid);
  getDb().prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, meta_json)
    VALUES ('nvidia', 'black-forest-labs/flux.1-schnell', 'M14 image', 'image', 1, 1, '', ?, NULL)
  `).run(keyId);
  return keyId;
}

function spendOneRequest(keyId: number): void {
  getDb().prepare(
    'INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 0)',
  ).run(keyId, new Date().toISOString().slice(0, 7));
}

const EMBED_BODY = { model: 'm14-embed', input: 'hello' };
const IMAGE_BODY = { prompt: 'a cat' };
const PII = 'qa-m1-4-user@example.com';

beforeEach(() => stubPublicDns());

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('M1.4 block cause on inference 429s', () => {
  pendente('AM1.4-1 embeddings monthly quota: key_quota in response and log', async () => {
    const { app, token, dashToken } = fresh();
    const keyId = addEmbeddingProvider('m14-quota');
    setMonthlyBudgetCaps(keyId, { tokenCap: 1 });

    const res = await request(app, '/v1/embeddings', EMBED_BODY, token, { 'X-Request-Id': 'acc-m14-1' });

    expect(res.status).toBe(429);
    expect(res.body?.error?.cause).toBe('key_quota');
    expect(res.headers.cause).toBe('key_quota');
    expect(res.body?.execution_id).toBe('acc-m14-1');
    const events = await routeBlocks(app, dashToken);
    const event = events.find(e => String(e.message).includes('surface=embeddings'));
    expect(event, 'route_blocked event with surface=embeddings').toBeDefined();
    expect(event?.requestId).toBe('acc-m14-1');
    expect(String(event?.message)).toContain('execution_id=acc-m14-1');
  });

  pendente('AM1.4-2 embeddings cooldown: cause is cooldown, distinct from quota', async () => {
    const { app, token } = fresh();
    const keyId = addEmbeddingProvider('m14-cooldown');
    setCooldown('custom', 'm14-embed', keyId, 600_000);

    const res = await request(app, '/v1/embeddings', EMBED_BODY, token, { 'X-Request-Id': 'acc-m14-2' });

    expect(res.status).toBe(429);
    expect(res.body?.error?.cause).toBe('cooldown');
    expect(res.headers.cause).toBe('cooldown');
    expect(res.body?.error?.cause).not.toBe('key_quota');
  });

  pendente('AM1.4-3 image generation quota: key_quota and surface=images', async () => {
    const { app, token, dashToken } = fresh();
    const keyId = addImageProvider();
    setMonthlyBudgetCaps(keyId, { requestCap: 1 });
    spendOneRequest(keyId);

    const res = await request(app, '/v1/images/generations', IMAGE_BODY, token, { 'X-Request-Id': 'acc-m14-3' });

    expect(res.status).toBe(429);
    expect(res.body?.error?.cause).toBe('key_quota');
    expect(res.headers.cause).toBe('key_quota');
    const events = await routeBlocks(app, dashToken);
    const event = events.find(e => String(e.message).includes('surface=images'));
    expect(event, 'route_blocked event with surface=images').toBeDefined();
    expect(event?.requestId).toBe('acc-m14-3');
  });

  pendente('AM1.4-4 fusion with every slot rate limited: provider_limit', async () => {
    const { app, token, dashToken } = fresh();
    const db = getDb();
    const pick = (platform: string) => (db.prepare(
      'SELECT model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY intelligence_rank LIMIT 1',
    ).get(platform) as { model_id: string }).model_id;
    const groqModel = pick('groq');
    const cerebrasModel = pick('cerebras');
    for (const platform of ['groq', 'cerebras', 'openrouter']) {
      const enc = encrypt(`k_${platform}_m14`);
      db.prepare(`INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES (?, 'm14-fusion', ?, ?, ?, 'healthy', 1)`).run(platform, enc.encrypted, enc.iv, enc.authTag);
    }
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('api.groq.com') || u.includes('api.cerebras.ai') || u.includes('openrouter.ai')) {
        return {
          ok: false, status: 429, headers: new Headers(),
          text: () => Promise.resolve('rate limited'),
          json: () => Promise.resolve({ error: { message: 'rate limited' } }),
        } as any;
      }
      return realFetch(url as any);
    });

    const res = await request(app, '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel] },
    }, token, { 'X-Request-Id': 'acc-m14-4' });

    expect(res.status).toBe(429);
    expect(res.body?.error?.cause).toBe('provider_limit');
    expect(res.headers.cause).toBe('provider_limit');
    expect(res.body?.execution_id).toBe('acc-m14-4');
    const events = await routeBlocks(app, dashToken);
    const event = events.find(e => String(e.message).includes('surface=fusion'));
    expect(event, 'route_blocked event with surface=fusion').toBeDefined();
    expect(event?.requestId).toBe('acc-m14-4');
  });

  pendente('AM1.4-5 log has no PII and one execution id per request', async () => {
    // One app/DB for both requests: a second fresh() would reset the database
    // and invalidate the dashboard session used to read the log.
    const { app, token, dashToken } = fresh();
    const embedKey = addEmbeddingProvider('m14-pii-embed');
    setMonthlyBudgetCaps(embedKey, { tokenCap: 1 });
    const a = await request(app, '/v1/embeddings', { model: 'm14-embed', input: PII }, token, {
      'X-Request-Id': 'acc-m14-5a',
    });

    const imageKey = addImageProvider();
    setMonthlyBudgetCaps(imageKey, { requestCap: 1 });
    spendOneRequest(imageKey);
    const b = await request(app, '/v1/images/generations', { prompt: PII }, token, {
      'X-Request-Id': 'acc-m14-5b',
    });

    expect(a.status).toBe(429);
    expect(b.status).toBe(429);
    const events = await routeBlocks(app, dashToken);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      const message = String(event?.message);
      expect(message).not.toContain(PII);
      expect(message).not.toContain('synthetic-m1-4-');
      expect(message).not.toContain('data:image');
      expect(message).not.toContain('freellmapi-');
    }
    const ids = events.map(e => e.requestId);
    expect(ids).toContain('acc-m14-5a');
    expect(ids).toContain('acc-m14-5b');
    expect(new Set(ids).size).toBe(ids.length);
  });
});
