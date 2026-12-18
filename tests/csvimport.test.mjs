// SKU CSV import: the initialQty column must become real stock on the Inventory screens.
// Run with:  npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const PORT = 3700 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { email: 's.connor@apexwms.io', password: 'Demo12345!' };
let proc;
let token = '';

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const inv = async () => (await api('GET', '/api/inventory')).body;
// What the Inventory screen shows: the total of the SKU's batches.
const screenStock = (data, sku) => data.batches.filter((b) => b.sku === sku).reduce((n, b) => n + (b.quantityOnHand || 0), 0);

const rows = [
  { sku: 'TST-CSV-001', name: 'Test Sauce A', category: 'flavoured sauce', minStockLevel: 30, reorderQuantity: 50, unitCost: 0, unit: 'carton', storageZone: 'DRY', description: '', initialQty: 298 },
  { sku: 'TST-CSV-002', name: 'Test Sauce B', category: 'flavoured sauce', minStockLevel: 30, reorderQuantity: 50, unitCost: 0, unit: 'carton', storageZone: 'DRY', description: '', initialQty: 0 },
  { sku: 'TST-CSV-003', name: 'Test Sauce C', category: 'syrup', minStockLevel: 30, reorderQuantity: 50, unitCost: 0, unit: 'carton', storageZone: 'DRY', description: '', initialQty: 12 }
];

before(async () => {
  proc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, PORT: String(PORT), WMS_STORE: 'memory', SEED_MODE: 'demo', WMS_TEST_HOOKS: '1',
           DEMO_USER_PASSWORD: ADMIN.password, NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  const login = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ADMIN) });
  token = (await login.json()).token;
  assert.ok(token);
});
after(() => proc && proc.kill());

test('new SKUs: initialQty becomes stock, unit cost 0 stays 0', async () => {
  const r = await api('POST', '/api/inventory/import-skus', { items: rows, mode: 'OVERWRITE' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.addedCount, 3);
  const data = await inv();
  assert.equal(screenStock(data, 'TST-CSV-001'), 298);
  assert.equal(screenStock(data, 'TST-CSV-002'), 0);
  assert.equal(screenStock(data, 'TST-CSV-003'), 12);
  const a = data.skus.find((s) => s.sku === 'TST-CSV-001');
  assert.equal(a.currentQty, 298);
  assert.equal(a.unitCost, 0);
  const b = data.batches.find((x) => x.sku === 'TST-CSV-001');
  assert.equal(b.batchNo, 'OPENING-STOCK');
  assert.equal(b.locationId, '0');
});

test('importing the same file again with Overwrite replaces, not doubles', async () => {
  const changed = rows.map((r) => (r.sku === 'TST-CSV-001' ? { ...r, initialQty: 250 } : r));
  await api('POST', '/api/inventory/import-skus', { items: changed, mode: 'OVERWRITE' });
  const data = await inv();
  assert.equal(screenStock(data, 'TST-CSV-001'), 250);
  assert.equal(data.batches.filter((b) => b.sku === 'TST-CSV-001').length, 1);
});

test('Match & Add Stock adds the quantity', async () => {
  await api('POST', '/api/inventory/import-skus', { items: [{ ...rows[2], initialQty: 8 }], mode: 'MERGE_STOCK' });
  assert.equal(screenStock(await inv(), 'TST-CSV-003'), 20);
});

test('Overwrite never replaces stock that was received into real batches', async () => {
  const r = await api('POST', '/api/inventory/import-batches', {
    items: [{ batchNo: 'REAL-LOT-1', sku: 'TST-CSV-002', quantityOnHand: 40, bestBeforeDate: '2027-12-31' }], mode: 'OVERWRITE'
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const again = await api('POST', '/api/inventory/import-skus', { items: [{ ...rows[1], initialQty: 999, name: 'Renamed B' }], mode: 'OVERWRITE' });
  assert.deepEqual(again.body.stockNotChanged, ['TST-CSV-002']);
  const data = await inv();
  assert.equal(screenStock(data, 'TST-CSV-002'), 40);
  assert.equal(data.skus.find((s) => s.sku === 'TST-CSV-002').name, 'Renamed B');
});

test('a negative quantity is rejected', async () => {
  const r = await api('POST', '/api/inventory/import-skus', { items: [{ ...rows[0], sku: 'TST-CSV-BAD', initialQty: -5 }] });
  assert.equal(r.body.rejectedCount, 1);
  assert.ok(!(await inv()).skus.some((s) => s.sku === 'TST-CSV-BAD'));
});
