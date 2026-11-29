import { describe, expect } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { initServerLogs, resetServerLogsForTest } from '../../lib/server-logs.js';
import { clearAllCooldowns, setCooldown } from '../../services/ratelimit.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { pendente } from '../helpers/pendente.js';

// Black-box acceptance for M1.5 (#28): Gemini and Ollama inbound requests
// carry one execution id, visible in X-Request-ID and in the route_blocked log
// event, with the third-party wire left untouched. Preparation uses the same
// seams as the existing gemini/ollama suites; every assertion is on HTTP
// responses or the dashboard log endpoint. No request reaches a real provider:
// all keyed models are in cooldown before dispatch.

interface Reply {
  status: number;
  body: any;
  headers: Record<string, string | null>;
}

interface LogEntry {
  event?: string;
  requestId?: string;
  message?: string;
}

async function request(
  app: Express,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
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
        requestId: res.headers.get('x-request-id'),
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
  setSetting('ollama_emulation', 'open-loopback');
  const enc = encrypt('synthetic-m1-5-key');
  const keyId = Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'm15-inbound', ?, ?, ?, 'healthy', 1)
  `).run(enc.encrypted, enc.iv, enc.authTag).lastInsertRowid);
  const rows = getDb().prepare('SELECT platform, model_id FROM models WHERE enabled = 1').all() as Array<{ platform: string; model_id: string }>;
  for (const row of rows) setCooldown(row.platform, row.model_id, keyId, 600_000);
  const app = createApp();
  return { app, token: getUnifiedApiKey(), dashToken: mintDashboardToken('qa-m1-5@example.com') };
}

async function routeBlocks(app: Express, dashToken: string): Promise<LogEntry[]> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/logs?event=route_blocked`, {
      headers: { Authorization: `Bearer ${dashToken}` },
    });
    if (res.status !== 200) throw new Error(`GET /api/logs responded ${res.status}`);
    const json: any = await res.json();
    const entries = Array.isArray(json?.entries) ? json.entries : [];
    return entries.filter((entry: LogEntry) => entry?.event === 'route_blocked');
  } finally {
    server.close();
  }
}

describe('M1.5 execution id on inbound chat', () => {
  pendente('AM1.5-1 Gemini blocked request: log id and header match', async () => {
    const { app, token, dashToken } = fresh();
    const res = await request(app, `/v1beta/models/auto:generateContent?key=${token}`,
      { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      { 'X-Request-Id': 'acc-gem-1' });

    expect(res.status).toBe(429);
    expect(res.headers.requestId).toBe('acc-gem-1');
    const events = await routeBlocks(app, dashToken);
    const event = events.find(e => String(e.message).includes('surface=inbound chat'));
    expect(event, 'route_blocked event with surface=inbound chat').toBeDefined();
    expect(event?.requestId).toBe('acc-gem-1');
    expect(String(event?.message)).toContain('execution_id=acc-gem-1');
  });

  pendente('AM1.5-2 Ollama blocked request: log id and header match', async () => {
    const { app, dashToken } = fresh();
    const res = await request(app, '/api/chat',
      { model: 'auto', messages: [{ role: 'user', content: 'hello' }] },
      { 'X-Request-Id': 'acc-oll-1' });

    expect(res.status).toBe(429);
    expect(res.headers.requestId).toBe('acc-oll-1');
    const events = await routeBlocks(app, dashToken);
    const event = events.find(e => String(e.message).includes('surface=inbound chat'));
    expect(event, 'route_blocked event with surface=inbound chat').toBeDefined();
    expect(event?.requestId).toBe('acc-oll-1');
    expect(String(event?.message)).toContain('execution_id=acc-oll-1');
  });

  pendente('AM1.5-3 two requests without a header get two distinct ids', async () => {
    const { app, dashToken } = fresh();
    const first = await request(app, `/v1beta/models/auto:generateContent?key=${getUnifiedApiKey()}`,
      { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] });
    const second = await request(app, '/api/chat',
      { model: 'auto', messages: [{ role: 'user', content: 'hello' }] });

    expect(first.status).toBe(429);
    expect(second.status).toBe(429);
    expect(first.headers.requestId).toBeTruthy();
    expect(second.headers.requestId).toBeTruthy();
    expect(first.headers.requestId).not.toBe(second.headers.requestId);

    const events = await routeBlocks(app, dashToken);
    const a = events.find(e => e.requestId === first.headers.requestId);
    const b = events.find(e => e.requestId === second.headers.requestId);
    expect(a, 'event for the first generated id').toBeDefined();
    expect(b, 'event for the second generated id').toBeDefined();
    expect(a?.requestId).toBe(first.headers.requestId);
    expect(b?.requestId).toBe(second.headers.requestId);
    expect(String(a?.message)).toContain(`execution_id=${first.headers.requestId}`);
    expect(String(b?.message)).toContain(`execution_id=${second.headers.requestId}`);
  });

  pendente('AM1.5-4 Gemini and Ollama wires keep their original error shape', async () => {
    const { app, token } = fresh();
    const geminiRes = await request(app, `/v1beta/models/auto:generateContent?key=${token}`,
      { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      { 'X-Request-Id': 'acc-wire-gem' });
    const ollamaRes = await request(app, '/api/chat',
      { model: 'auto', messages: [{ role: 'user', content: 'hello' }] },
      { 'X-Request-Id': 'acc-wire-oll' });

    expect(geminiRes.status).toBe(429);
    expect(ollamaRes.status).toBe(429);
    // Third-party wires: Gemini nests the error, Ollama uses a plain string.
    expect(geminiRes.body?.error).toMatchObject({ code: 429 });
    expect(typeof geminiRes.body?.error?.message).toBe('string');
    expect(typeof ollamaRes.body?.error).toBe('string');
    expect(JSON.stringify(geminiRes.body)).not.toContain('execution_id');
    expect(JSON.stringify(ollamaRes.body)).not.toContain('execution_id');
    // The execution id lives in the header, not in the wire (ADR-015).
    expect(geminiRes.headers.requestId).toBe('acc-wire-gem');
    expect(ollamaRes.headers.requestId).toBe('acc-wire-oll');
  });
});
