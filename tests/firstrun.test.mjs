// First start on an empty database (the real-world path): no demo data, admin from .env.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const PORT = 3700 + Math.floor(Math.random() * 200);
const RESET_KEY_FILE = path.join(os.tmpdir(), `apexwms-reset-${PORT}-${process.pid}.key`);
const BASE = `http://127.0.0.1:${PORT}`;
let proc;
const logs = [];
before(async () => {
  proc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, PORT: String(PORT), WMS_STORE: 'memory', ADMIN_EMAIL: 'boss@mayralab.test', ADMIN_PASSWORD: 'BossPass123', NODE_ENV: 'production', RESET_KEY_FILE },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout.on('data', (d) => logs.push(String(d)));
  proc.stderr.on('data', (d) => logs.push(String(d)));
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 500)); }
});
after(() => {
  if (proc) proc.kill();
  fs.rmSync(RESET_KEY_FILE, { force: true });
});

const call = async (method, path, body, token) => {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};


// New users get a temporary password. Sign in once and replace it (then set it back), so later
// checks test the role and not the "choose a new password" block.
const activate = async (email, pw, callFn) => {
  const t = (await callFn('POST', '/api/auth/login', { email, password: pw })).body.token;
  assert.equal((await callFn('POST', '/api/auth/change-password', { currentPassword: pw, newPassword: pw + 'Tmp' }, t)).status, 200);
  assert.equal((await callFn('POST', '/api/auth/change-password', { currentPassword: pw + 'Tmp', newPassword: pw }, t)).status, 200);
};

test('first run creates only the admin from .env, with the product catalog but no demo stock/users', async () => {
  const login = await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'BossPass123' });
  assert.equal(login.status, 200, logs.join(''));
  const token = login.body.token;
  const users = (await call('GET', '/api/users', undefined, token)).body;
  assert.equal(users.length, 1);
  assert.equal(users[0].role, 'Admin');
  const inv = (await call('GET', '/api/inventory', undefined, token)).body;
  assert.ok(inv.skus.length > 0, 'catalog (SKUs) is loaded');
  assert.ok(inv.locations.length > 0, 'bin locations are loaded');
  assert.equal(inv.batches.length, 0, 'no demo batches');
  assert.equal((await call('GET', '/api/orders', undefined, token)).body.length, 0, 'no demo orders');
});

test('the admin can change their own password; the old one stops working', async () => {
  const token = (await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'BossPass123' })).body.token;
  assert.equal((await call('POST', '/api/auth/change-password', { currentPassword: 'wrong', newPassword: 'NewPass12345' }, token)).status, 400);
  assert.equal((await call('POST', '/api/auth/change-password', { currentPassword: 'BossPass123', newPassword: 'NewPass12345' }, token)).status, 200);
  assert.equal((await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'BossPass123' })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).status, 200);
});

test('the last Admin cannot be deleted or demoted', async () => {
  const token = (await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).body.token;
  const me = (await call('GET', '/api/auth/me', undefined, token)).body.user;
  assert.equal((await call('DELETE', `/api/users/${me.id}`, undefined, token)).status, 400);
  assert.equal((await call('PUT', `/api/users/${me.id}`, { role: 'QA' }, token)).status, 400);
});

test('role permissions are stored on the server and enforced', async () => {
  const token = (await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).body.token;
  await call('POST', '/api/users', { name: 'Rita Receiver', email: 'rita@test', role: 'Operation', password: 'Receiver123' }, token);
  await activate('rita@test', 'Receiver123', call);
  const rt = (await call('POST', '/api/auth/login', { email: 'rita@test', password: 'Receiver123' })).body.token;
  const body = { sku: 'X', batchNo: 'b', bestBeforeDate: '2030-01-01', locationId: 'A-01-01', quantity: 1 };
  assert.equal((await call('POST', '/api/inventory/receive', body, rt)).status, 404); // allowed (SKU simply does not exist)
  const perms = (await call('GET', '/api/role-permissions', undefined, token)).body;
  perms.Operation = perms.Operation.filter((p) => p !== 'inbound:receive' && p !== 'inventory:write');
  assert.equal((await call('PUT', '/api/role-permissions', perms, token)).status, 200);
  assert.equal((await call('POST', '/api/inventory/receive', body, rt)).status, 403); // now refused
});

test('only the Admin role may change role permissions, even if another role has settings:manage', async () => {
  const token = (await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).body.token;
  const perms = (await call('GET', '/api/role-permissions', undefined, token)).body;
  perms.Warehouse = [...new Set([...perms.Warehouse, 'settings:manage'])];
  assert.equal((await call('PUT', '/api/role-permissions', perms, token)).status, 200);
  await call('POST', '/api/users', { name: 'Wally Warehouse', email: 'wally@test', role: 'Warehouse', password: 'Warehouse123' }, token);
  await activate('wally@test', 'Warehouse123', call);
  const wt = (await call('POST', '/api/auth/login', { email: 'wally@test', password: 'Warehouse123' })).body.token;
  const res = await call('PUT', '/api/role-permissions', { ...perms, QA: [] }, wt);
  assert.equal(res.status, 403);
  assert.notDeepEqual((await call('GET', '/api/role-permissions', undefined, token)).body.QA, []);
});

test('Admin can add, rename and delete roles; others cannot; Admin role is protected', async () => {
  const token = (await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).body.token;
  const wt = (await call('POST', '/api/auth/login', { email: 'wally@test', password: 'Warehouse123' })).body.token;

  // add
  const added = await call('POST', '/api/roles', { name: 'Logistics' }, token);
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.Logistics, ['inventory:read']);
  assert.equal((await call('POST', '/api/roles', { name: 'logistics' }, token)).status, 400, 'duplicate name (any case)');
  assert.equal((await call('POST', '/api/roles', { name: '..' }, token)).status, 400, 'bad name');
  assert.equal((await call('POST', '/api/roles', { name: 'Sneaky' }, wt)).status, 403, 'non-Admin refused');

  // the new role can be given to a user and its permissions edited
  const made = await call('POST', '/api/users', { name: 'Lou Logistics', email: 'lou@test', role: 'Logistics', password: 'Logistics123' }, token);
  assert.equal(made.status, 200);
  await activate('lou@test', 'Logistics123', call);
  const perms = (await call('GET', '/api/role-permissions', undefined, token)).body;
  perms.Logistics = ['inventory:read', 'orders:view'];
  assert.deepEqual((await call('PUT', '/api/role-permissions', perms, token)).body.Logistics, ['inventory:read', 'orders:view']);

  // rename: users follow, permissions and position kept
  assert.equal((await call('PUT', '/api/roles/Logistics', { newName: 'Dispatch' }, wt)).status, 403);
  const renamed = await call('PUT', '/api/roles/Logistics', { newName: 'Dispatch' }, token);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.Logistics, undefined);
  assert.deepEqual(renamed.body.Dispatch, ['inventory:read', 'orders:view']);
  assert.equal(Object.keys(renamed.body).at(-1), 'Dispatch');
  const lou = (await call('GET', '/api/users', undefined, token)).body.find((u) => u.email === 'lou@test');
  assert.equal(lou.role, 'Dispatch');
  assert.equal((await call('PUT', '/api/roles/Dispatch', { newName: 'qa' }, token)).status, 400, 'clashes with QA');

  // Admin role cannot be renamed or deleted
  assert.equal((await call('PUT', '/api/roles/Admin', { newName: 'Boss' }, token)).status, 400);
  assert.equal((await call('DELETE', '/api/roles/Admin', undefined, token)).status, 400);

  // delete: refused while a user has the role
  assert.equal((await call('DELETE', '/api/roles/Dispatch', undefined, token)).status, 400);
  assert.equal((await call('PUT', `/api/users/${lou.id}`, { role: 'QA' }, token)).status, 200);
  assert.equal((await call('DELETE', '/api/roles/Dispatch', undefined, wt)).status, 403);
  const del = await call('DELETE', '/api/roles/Dispatch', undefined, token);
  assert.equal(del.status, 200);
  assert.equal(del.body.Dispatch, undefined);
  assert.equal((await call('POST', '/api/users', { name: 'x', email: 'x@test', role: 'Dispatch', password: 'Whatever123' }, token)).status, 400);

  // role names with spaces work in the address
  assert.equal((await call('POST', '/api/roles', { name: 'Night Shift' }, token)).status, 200);
  assert.equal((await call('DELETE', `/api/roles/${encodeURIComponent('Night Shift')}`, undefined, token)).status, 200);
});

test('the AI Agent API (key, tools, chat) is for the Admin role only; the API key still works', async () => {
  const token = (await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).body.token;
  const wt = (await call('POST', '/api/auth/login', { email: 'wally@test', password: 'Warehouse123' })).body.token;
  // Warehouse (which also has settings:manage from an earlier test) is refused everywhere under /api/agent/
  assert.equal((await call('GET', '/api/agent/key', undefined, wt)).status, 403);
  assert.equal((await call('GET', '/api/agent/v1/status', undefined, wt)).status, 403);
  assert.equal((await call('POST', '/api/agent/v1/execute', { tool: 'get_inventory', parameters: {} }, wt)).status, 403);
  // Admin is allowed
  const key = await call('GET', '/api/agent/key', undefined, token);
  assert.equal(key.status, 200);
  assert.equal((await call('GET', '/api/agent/v1/status', undefined, token)).status, 200);
  // an external agent with the X-API-Key is still allowed
  const r = await fetch(BASE + '/api/agent/v1/status', { headers: { 'X-API-Key': key.body.apiKey } });
  assert.equal(r.status, 200);
});

test('a password set by an Admin is temporary: the person must choose their own before doing anything else', async () => {
  const token = (await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).body.token;
  const made = await call('POST', '/api/users', { name: 'Tina Temp', email: 'tina@test', role: 'QA', password: 'TempPass123' }, token);
  assert.equal(made.status, 200);
  const login = await call('POST', '/api/auth/login', { email: 'tina@test', password: 'TempPass123' });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.mustChangePassword, true);
  const tt = login.body.token;
  // blocked from everything except "who am I" and changing the password
  const blocked = await call('GET', '/api/inventory', undefined, tt);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal((await call('GET', '/api/auth/me', undefined, tt)).status, 200);
  assert.equal((await call('POST', '/api/auth/change-password', { currentPassword: 'TempPass123', newPassword: 'TempPass123' }, tt)).status, 400, 'same password refused');
  assert.equal((await call('POST', '/api/auth/change-password', { currentPassword: 'TempPass123', newPassword: 'TinaOwn12345' }, tt)).status, 200);
  assert.equal((await call('GET', '/api/auth/me', undefined, tt)).body.user.mustChangePassword, false);
  assert.equal((await call('GET', '/api/inventory', undefined, tt)).status, 200);

  // an Admin resetting her password makes it temporary again
  assert.equal((await call('PUT', `/api/users/${made.body.user.id}`, { password: 'ResetPass123' }, token)).status, 200);
  const again = await call('POST', '/api/auth/login', { email: 'tina@test', password: 'ResetPass123' });
  assert.equal(again.body.user.mustChangePassword, true);
  assert.equal((await call('GET', '/api/inventory', undefined, again.body.token)).status, 403);

  // an Admin changing their OWN password in the user form is not forced to change it again
  const me = (await call('GET', '/api/auth/me', undefined, token)).body.user;
  assert.equal((await call('PUT', `/api/users/${me.id}`, { password: 'NewPass12345' }, token)).status, 200);
  assert.equal((await call('GET', '/api/inventory', undefined, token)).status, 200);
});

test('the reset-password command on the server PC resets a password (temporary) and needs the key file', async () => {
  const run = (args, env = {}) =>
    promisify(execFile)(process.execPath, ['deploy/windows/reset-password.cjs', ...args], { env: { ...process.env, PORT: String(PORT), RESET_KEY_FILE, ...env } })
      .then((r) => ({ code: 0, out: r.stdout }))
      .catch((e) => ({ code: e.code, out: String(e.stdout) + String(e.stderr) }));

  // the boss "forgot" the password
  const ok = await run(['boss@mayralab.test', 'Rescue-12345']);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /Password reset for/);
  assert.equal((await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).status, 401);
  const login = await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'Rescue-12345' });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.mustChangePassword, true);
  assert.equal((await call('POST', '/api/auth/change-password', { currentPassword: 'Rescue-12345', newPassword: 'NewPass12345' }, login.body.token)).status, 200);
  const logs = (await call('GET', '/api/audit-logs', undefined, login.body.token)).body;
  assert.ok(logs.some((l) => l.actionType === 'PASSWORD_RESET_ON_SERVER'));

  // unknown account, short password
  assert.notEqual((await run(['nobody@test', 'Whatever123'])).code, 0);
  assert.notEqual((await run(['boss@mayralab.test', 'short'])).code, 0);

  // without the right key (e.g. from a workstation) the server refuses
  const noKey = await call('POST', '/api/local/reset-password', { login: 'boss@mayralab.test', password: 'Hacker12345' });
  assert.equal(noKey.status, 403);
  const wrongKey = await fetch(BASE + '/api/local/reset-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Reset-Key': 'x'.repeat(64) },
    body: JSON.stringify({ login: 'boss@mayralab.test', password: 'Hacker12345' })
  });
  assert.equal(wrongKey.status, 403);
  assert.equal((await call('POST', '/api/auth/login', { email: 'boss@mayralab.test', password: 'NewPass12345' })).status, 200);
});
