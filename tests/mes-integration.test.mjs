// MES -> ApexWMS finished-goods sync. Run with:  npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const KEY = 'wms_live_test';
const START = 3700 + Math.floor(Math.random() * 200);
const procs = [];
async function start(port, env) {
  const p = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, PORT: String(port), SEED_MODE: 'demo', AGENT_API_KEY: KEY, DEMO_USER_PASSWORD: 'Demo12345!', NODE_ENV: 'production', ...env },
    stdio: 'ignore'
  });
  procs.push(p);
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('service did not start');
}
const call = async (port, method, path, body, headers = { 'X-API-Key': KEY }) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const URL = '/api/integration/mes/finished-goods';
let sku;
const lot = (o = {}) => ({ lotNumber: 'FG-TEST-1', batchNumber: 'JO-1', sku, quantityProduced: 10, productionDate: '2026-12-17', expiryDate: '2030-01-01', qcStatus: 'Released', unitCost: 2, ...o });
const send = async (...items) => (await call(START, 'POST', URL, { items })).body;
const find = async (n = 'FG-TEST-1') => (await call(START, 'GET', '/api/inventory')).body.batches.filter((b) => b.batchNo === n);

before(async () => {
  await start(START, { WMS_STORE: 'memory' });
  sku = (await call(START, 'GET', '/api/inventory')).body.skus[0].sku;
});
after(() => procs.forEach((p) => p.kill()));

test('needs the API key; a signed-in person is refused', async () => {
  assert.equal((await call(START, 'POST', URL, { items: [lot()] }, {})).status, 401);
  const login = await call(START, 'POST', '/api/auth/login', { email: 's.connor@apexwms.io', password: 'Demo12345!' }, {});
  assert.equal((await call(START, 'POST', URL, { items: [lot()] }, { Authorization: `Bearer ${login.body.token}` })).status, 403);
});
test('a new lot is received once, and re-sending changes nothing', async () => {
  assert.equal((await send(lot())).created, 1);
  assert.equal((await send(lot())).unchanged, 1);
  const b = await find();
  assert.equal(b.length, 1);
  assert.equal(b[0].quantityOnHand, 10);
  assert.equal(b[0].mesReceivedQty, 10);
  // MES lots go to the default facility (the first active one)
  const facs = (await call(START, 'GET', '/api/inventory')).body.facilities;
  assert.equal(b[0].facilityId, (facs.find((f) => f.status === 'ACTIVE') || facs[0]).id);
});
test('a changed quantity applies only the difference', async () => {
  assert.equal((await send(lot({ quantityProduced: 14 }))).updated, 1);
  assert.equal((await find())[0].quantityOnHand, 14);
  await send(lot());
  assert.equal((await find())[0].quantityOnHand, 10);
});
test('a corrected cost updates the lot; 0 (no cost yet) and other fields change nothing', async () => {
  const before = (await find())[0];
  assert.equal((await send(lot({ unitCost: 5.5 }))).updated, 1);
  const after = (await find())[0];
  assert.deepEqual(after, { ...before, unitCost: 5.5 });
  assert.equal((await send(lot({ unitCost: 0 }))).unchanged, 1);
  assert.equal((await find())[0].unitCost, 5.5);
  assert.equal((await send(lot())).updated, 1);
});
test('QC hold quarantines the lot and release frees it', async () => {
  await send(lot({ qcStatus: 'Quarantined' }));
  let b = (await find())[0];
  assert.equal(b.status, 'QUARANTINED');
  assert.equal(b.quantityAvailable, 0);
  await send(lot());
  b = (await find())[0];
  assert.equal(b.status, 'ACTIVE');
  assert.equal(b.quantityAvailable, 10);
});
test('an unknown SKU fails alone; other lots still go in', async () => {
  const r = await send(lot({ lotNumber: 'FG-BAD', sku: 'NO-SUCH-SKU' }), lot({ lotNumber: 'FG-TEST-2' }));
  assert.equal(r.errors, 1);
  assert.equal(r.created, 1);
  assert.equal((await find('FG-TEST-2')).length, 1);
});
test('the audit log names the MES, not the AI agent', async () => {
  const logs = (await call(START, 'GET', '/api/audit-logs')).body;
  const a = logs.find((x) => x.actionType === 'MES_FINISHED_GOODS_SYNC');
  assert.equal(a.userName, 'MES Integration');
});
test('without SQL Server the lots are refused, so the MES keeps them', async () => {
  await start(START + 1, { NODE_ENV: 'development', WMS_STORE: 'mssql', MSSQL_SERVER: '127.0.0.1', MSSQL_PORT: '1', MSSQL_USER: 'x', MSSQL_PASSWORD: 'x' });
  assert.equal((await call(START + 1, 'POST', URL, { items: [lot()] })).status, 503);
});
