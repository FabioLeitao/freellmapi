import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { readFileSync } from 'node:fs';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { pendente } from '../helpers/pendente.js';

// Black-box acceptance for M1.6 (#30): the operator reads the router's trace
// lines in `podman logs`; the client must appear as the classified enum and
// never as raw User-Agent, IP or e-mail. The spy on console.log captures what
// the operator would see, not internal state. Requests go through the real app
// on an ephemeral port; the provider fetch is simulated so no call leaves the
// host.

interface Reply {
  status: number;
  body: any;
}

const realFetch = globalThis.fetch;
const shortId = (id: string) => id.replace(/-/g, '').slice(0, 6);

function fresh() {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns();
  const enc = encrypt('synthetic-m1-6-key');
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'm16-trace', ?, ?, ?, 'healthy', 1)
  `).run(enc.encrypted, enc.iv, enc.authTag);
  const app = createApp();
  return { app, token: getUnifiedApiKey() };
}

async function blocked(app: Express, token: string, requestId: string, userAgent: string) {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:')) return realFetch(url as any);
    return {
      ok: false, status: 429, headers: new Headers(),
      text: () => Promise.resolve('rate limited'),
      json: () => Promise.resolve({ error: { message: 'rate limited' } }),
    } as any;
  });
  try {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const { port } = server.address() as { port: number };
    let reply: Reply;
    try {
      const res = await realFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': userAgent,
          'X-Request-Id': requestId,
        },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hello' }] }),
      });
      reply = { status: res.status, body: await res.json().catch(() => null) };
    } finally {
      server.close();
    }
    return { reply, lines: lines.filter(line => /^\[(Proxy|Responses)\]/.test(line)) };
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('M1.6 client on router trace lines', () => {
  pendente('AM1.6-1 start lines name the classified client and the request', async () => {
    const { app, token } = fresh();
    const a = await blocked(app, token, 'opn-1001', 'opencode/1.2.3');
    // A provider 429 puts the model on cooldown; the second client needs a
    // route of its own so its start line is emitted too.
    clearAllCooldowns();
    const b = await blocked(app, token, 'hrm-2002', 'hermes-agent');

    expect(a.reply.status).toBe(429);
    expect(b.reply.status).toBe(429);
    const aStart = a.lines.find(line => line.includes(' start ') && line.includes(shortId('opn-1001')));
    const bStart = b.lines.find(line => line.includes(' start ') && line.includes(shortId('hrm-2002')));
    expect(aStart, `start line with id ${shortId('opn-1001')}`).toBeDefined();
    expect(bStart, `start line with id ${shortId('hrm-2002')}`).toBeDefined();
    expect(aStart).toContain('client=opencode');
    expect(bStart).toContain('client=hermes-agent');
  });

  pendente('AM1.6-2 fail lines carry the same client as their start line', async () => {
    const { app, token } = fresh();
    const a = await blocked(app, token, 'opn-1003', 'opencode/1.2.3');

    expect(a.reply.status).toBe(429);
    const fails = a.lines.filter(line => line.includes(' fail ') && line.includes(shortId('opn-1003')));
    expect(fails.length).toBeGreaterThan(0);
    for (const line of fails) expect(line).toContain('client=opencode');
  });

  pendente('AM1.6-3 no raw User-Agent, e-mail or hostname reaches the log', async () => {
    const ua = 'opencode/1.2.3 qa-m1-6@example.com relay.internal';
    const { app, token } = fresh();
    const res = await blocked(app, token, 'opn-1004', ua);

    expect(res.reply.status).toBe(429);
    const starts = res.lines.filter(line => line.includes(' start '));
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.some(line => line.includes('client=opencode'))).toBe(true);
    for (const line of res.lines) {
      expect(line).not.toContain('qa-m1-6@example.com');
      expect(line).not.toContain('relay.internal');
      expect(line).not.toContain('opencode/1.2.3');
    }
  });

  // The README is already delivered on main by the architect, so this is not
  // marked pendente: making it pendente would break the strict marker (it
  // passes before the dev touches the code). AM1.6-4 checks the operator-visible
  // documentation without running any container command.
  it('AM1.6-4 the fork README documents read-only grep by client', () => {
    const readme = readFileSync(new URL('../../../../docs/fork/README.md', import.meta.url), 'utf8');
    expect(readme).toContain("podman logs freellmapi_freellmapi_1 | grep 'client=opencode'");
    expect(readme).toContain("grep 'client=deepseek-harness'");
    expect(readme).toContain('requests.client_agent');
    expect(readme).toContain('REQUEST_ANALYTICS_LOG_CLIENT=false');
    expect(readme).not.toContain('podman-compose up');
    expect(readme).not.toContain('install.sh');
  });
});
