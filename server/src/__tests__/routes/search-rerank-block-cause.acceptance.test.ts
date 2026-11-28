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
import { seedSearchEngines } from '../helpers/search-engines.js';

// Black-box acceptance for M1.7 (#36): 429s from /v1/search and /v1/rerank
// carry a distinct cause in the response and in the operator's log. Every
// assertion is on HTTP or the dashboard log endpoint; provider fetch is
// simulated and preparation uses the same seams as the existing route suites.
// No request reaches a real provider, the local :3001 or the real database.

interface Reply {
  status: number;
  body: any;
  headers: Record<string, string | null>;
}

interface LogEntry {
  requestId?: string;
  message?: string;
}

const realFetch = globalThis.fetch;
const SEARCH_BODY = { query: 'capital of France' };
const RERANK_BODY = { query: 'capital', documents: ['Paris is the capital of France.'] };
const PII = 'qa-m1-7-user@example.com';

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
    try { json = JSON.parse(text); } catch { /* non-JSON response */ }
    return {
      status: res.status,
      body: json,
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
  clearAllCooldowns();
  resetServerLogsForTest();
  initServerLogs();
  seedSearchEngines();
  const app = createApp();
  return { app, token: getUnifiedApiKey(), dashToken: mintDashboardToken('qa-m1-7@example.com') };
}

async function routeBlocks(app: Express, dashToken: string): Promise<LogEntry[]> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    const res = await realFetch(`http://127.0.0.1:${port}/api/logs?event=route_blocked`, {
      headers: { Authorization: `Bearer ${dashToken}` },
    });
    if (res.status !== 200) throw new Error(`GET /api/logs responded ${res.status}`);
    const json: any = await res.json();
    const entries = Array.isArray(json?.entries) ? json.entries : [];
    return entries.filter((entry: LogEntry) => String(entry?.message).includes('route_blocked') || entry?.event === 'route_blocked');
  } finally {
    server.close();
  }
}

function addKey(platform: string, label: string, requestCap?: number): number {
  const enc = encrypt('synthetic-m1-7-key');
  const id = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled${requestCap === undefined ? '' : ', monthly_request_cap'})
    VALUES (?, ?, ?, ?, ?, 'healthy', 1${requestCap === undefined ? '' : ', ?'})
  `).run(platform, label, enc.encrypted, enc.iv, enc.authTag, ...(requestCap === undefined ? [] : [requestCap])).lastInsertRowid;
  return Number(id);
}

function spendOneRequest(keyId: number): void {
  getDb().prepare(
    'INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 0)',
  ).run(keyId, new Date().toISOString().slice(0, 7));
}

function coolDownAllSearchEngines(): void {
  const rows = getDb().prepare("SELECT platform, model_id FROM media_models WHERE modality = 'search' AND enabled = 1").all() as Array<{ platform: string; model_id: string }>;
  const ids = getDb().prepare('SELECT id FROM api_keys').all() as Array<{ id: number }>;
  for (const row of rows) for (const { id } of ids) setCooldown(row.platform, row.model_id, id, 600_000);
}

function provider429(retryAfter: string) {
  return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'Retry-After': retryAfter },
  });
}

beforeEach(() => stubPublicDns());

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('M1.7 block cause on search and rerank 429s', () => {
  pendente('AM1.7-1 search monthly quota: key_quota in response and log', async () => {
    const { app, token, dashToken } = fresh();
    const keyId = addKey('tavily', 'm17-search-quota');
    setMonthlyBudgetCaps(keyId, { requestCap: 1 });
    spendOneRequest(keyId);

    const res = await request(app, '/v1/search', SEARCH_BODY, token, { 'X-Request-Id': 'acc-m17-1' });

    expect(res.status).toBe(429);
    expect(res.body?.error?.cause).toBe('key_quota');
    expect(res.headers.cause).toBe('key_quota');
    expect(res.body?.execution_id).toBe('acc-m17-1');
    const events = await routeBlocks(app, dashToken);
    const event = events.find(e => String(e.message).includes('surface=search'));
    expect(event, 'route_blocked event with surface=search').toBeDefined();
    expect(event?.requestId).toBe('acc-m17-1');
    expect(String(event?.message)).toContain('execution_id=acc-m17-1');
  });

  pendente('AM1.7-2 search keys cooling down: cause is cooldown', async () => {
    const { app, token } = fresh();
    addKey('tavily', 'm17-search-cooldown');
    coolDownAllSearchEngines();

    const res = await request(app, '/v1/search', SEARCH_BODY, token, { 'X-Request-Id': 'acc-m17-2' });

    expect(res.status).toBe(429);
    expect(res.body?.error?.cause).toBe('cooldown');
    expect(res.headers.cause).toBe('cooldown');
    expect(res.body?.error?.cause).not.toBe('key_quota');
  });

  pendente('AM1.7-3 rerank monthly quota: key_quota and surface=rerank', async () => {
    const { app, token, dashToken } = fresh();
    const keyId = addKey('cohere', 'm17-rerank-quota', 1);
    spendOneRequest(keyId);

    const res = await request(app, '/v1/rerank', RERANK_BODY, token, { 'X-Request-Id': 'acc-m17-3' });

    expect(res.status).toBe(429);
    expect(res.body?.error?.cause).toBe('key_quota');
    expect(res.headers.cause).toBe('key_quota');
    const events = await routeBlocks(app, dashToken);
    const event = events.find(e => String(e.message).includes('surface=rerank'));
    expect(event, 'route_blocked event with surface=rerank').toBeDefined();
    expect(event?.requestId).toBe('acc-m17-3');
  });

  pendente('AM1.7-4 provider 429 on both endpoints: provider_limit with Retry-After preserved', async () => {
    const first = fresh();
    addKey('tavily', 'm17-search-provider');
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1:')) return realFetch(url as any);
      return provider429('17');
    });
    const search = await request(first.app, '/v1/search', SEARCH_BODY, first.token, { 'X-Request-Id': 'acc-m17-4a' });
    expect(search.status).toBe(429);
    expect(search.body?.error?.cause).toBe('provider_limit');
    expect(search.headers.cause).toBe('provider_limit');
    expect(search.headers.retryAfter).toBeTruthy();

    // A fresh app/DB keeps this case independent: cooldowns from the first
    // provider 429 cannot mask the rerank route.
    const events = await routeBlocks(first.app, first.dashToken);
    expect(events.some(e => String(e.message).includes('surface=search'))).toBe(true);
    vi.restoreAllMocks();

    const second = fresh();
    addKey('cohere', 'm17-rerank-provider');
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1:')) return realFetch(url as any);
      return provider429('17');
    });
    const rerank = await request(second.app, '/v1/rerank', RERANK_BODY, second.token, { 'X-Request-Id': 'acc-m17-4b' });
    expect(rerank.status).toBe(429);
    expect(rerank.body?.error?.cause).toBe('provider_limit');
    expect(rerank.headers.cause).toBe('provider_limit');
    expect(rerank.headers.retryAfter).toBeTruthy();
  });

  pendente('AM1.7-5 log has no query, document or key and one id per request', async () => {
    const { app, token, dashToken } = fresh();
    const searchKey = addKey('tavily', 'm17-pii-search');
    setMonthlyBudgetCaps(searchKey, { requestCap: 1 });
    spendOneRequest(searchKey);
    const rerankKey = addKey('cohere', 'm17-pii-rerank', 1);
    spendOneRequest(rerankKey);

    const a = await request(app, '/v1/search', { query: PII }, token, { 'X-Request-Id': 'acc-m17-5a' });
    const b = await request(app, '/v1/rerank', { query: 'capital', documents: [PII] }, token, { 'X-Request-Id': 'acc-m17-5b' });

    expect(a.status).toBe(429);
    expect(b.status).toBe(429);
    const events = await routeBlocks(app, dashToken);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      const message = String(event?.message);
      expect(message).not.toContain(PII);
      expect(message).not.toContain('synthetic-m1-7-');
      expect(message).not.toContain('capital of France');
      expect(message).not.toContain('freellmapi-');
    }
    expect(events.some(e => e.requestId === 'acc-m17-5a')).toBe(true);
    expect(events.some(e => e.requestId === 'acc-m17-5b')).toBe(true);
  });
});
