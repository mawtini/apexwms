// The live service waits for SQL Server instead of running on temporary memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { MemoryStore, connectWithRetry } from '../server/store';

test('keeps trying until the database answers, and slows down after a refused login', async () => {
  const errors: any[] = [new Error('refused'), Object.assign(new Error('Login failed'), { code: 'ELOGIN' })];
  const waits: number[] = [];
  let made = 0;
  const store = await connectWithRetry(() => {
    made++;
    const s = new MemoryStore();
    const e = errors.shift();
    if (e) s.init = async () => { throw e; };
    return s;
  }, async (ms) => { waits.push(ms); });
  assert.ok(store);
  assert.equal(made, 3);
  assert.deepEqual(waits, [5000, 120000]);
});

test('in production it does not serve anything while SQL Server is down, and keeps running', async () => {
  const port = 4200 + Math.floor(Math.random() * 300);
  let log = '';
  const p = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production', WMS_STORE: 'mssql', MSSQL_SERVER: '127.0.0.1', MSSQL_PORT: '1', MSSQL_USER: 'x', MSSQL_PASSWORD: 'x' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  p.stdout.on('data', (d) => (log += d));
  p.stderr.on('data', (d) => (log += d));
  try {
    for (let i = 0; i < 60 && !log.includes('attempt 2'); i++) await new Promise((r) => setTimeout(r, 500));
    assert.match(log, /attempt 2/);
    assert.equal(p.exitCode, null);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`));
  } finally {
    p.kill();
  }
});
