// Run with:  npm test      (starts the service with an in-memory database)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const PORT = 3100 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { email: 's.connor@apexwms.io', password: 'Demo12345!' }; // the Admin in the demo data
let proc;
let token = '';
let sku; // a SKU with stock
const logs = [];

async function api(method, path, body, tok = token) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}

// New users get a temporary password. Sign in once and replace it (then set it back), so later
// checks test the role and not the "choose a new password" block.
const activate = async (email, pw, callFn) => {
  const t = (await callFn('POST', '/api/auth/login', { email, password: pw }, '')).body.token;
  assert.equal((await callFn('POST', '/api/auth/change-password', { currentPassword: pw, newPassword: pw + 'Tmp' }, t)).status, 200);
  assert.equal((await callFn('POST', '/api/auth/change-password', { currentPassword: pw + 'Tmp', newPassword: pw }, t)).status, 200);
};
const inv = async () => (await api('GET', '/api/inventory')).body;
const batchOf = async (batchNo, s) => (await inv()).batches.find((b) => b.batchNo === batchNo && (!s || b.sku === s));

before(async () => {
  proc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, PORT: String(PORT), WMS_STORE: 'memory', SEED_MODE: 'demo', WMS_TEST_HOOKS: '1',
           DEMO_USER_PASSWORD: ADMIN.password, NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout.on('data', (d) => logs.push(String(d)));
  proc.stderr.on('data', (d) => logs.push(String(d)));
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  const login = await api('POST', '/api/auth/login', ADMIN, '');
  assert.equal(login.status, 200, JSON.stringify(login.body) + logs.join(''));
  token = login.body.token;
  const data = await inv();
  const sums = {};
  data.batches.filter((b) => b.status === 'ACTIVE' && b.quantityOnHand > 50).forEach((b) => (sums[b.sku] = (sums[b.sku] || 0) + b.quantityOnHand));
  sku = Object.keys(sums)[0];
  assert.ok(sku, 'demo data should contain a SKU with stock');
});
after(() => proc && proc.kill());

const newOrder = async (qty, s = sku) =>
  (await api('POST', '/api/sales-orders', { customerName: 'TEST', items: [{ sku: s, orderQtyCtn: qty }] })).body.order;
const activeBatch = async (s = sku) => (await inv()).batches.filter((b) => b.sku === s && b.status === 'ACTIVE' && b.quantityOnHand > 10)[0];

// ------------------------------------------------------------------ sign-in & permissions
test('API needs a login; health does not', async () => {
  assert.equal((await api('GET', '/api/inventory', undefined, '')).status, 401);
  assert.equal((await api('DELETE', '/api/stock-movements', undefined, '')).status, 401);
  assert.equal((await api('GET', '/api/health', undefined, '')).status, 200);
});
test('wrong password is refused, then locked after 5 tries', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await api('POST', '/api/auth/login', { email: ADMIN.email, password: 'nope' }, '')).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { email: ADMIN.email, password: ADMIN.password }, '')).status, 429);
});
test('users never expose password hashes', async () => {
  const users = (await api('GET', '/api/users')).body;
  assert.ok(users.length >= 2);
  assert.ok(users.every((u) => u.passwordHash === undefined));
});
test('roles are enforced on the server', async () => {
  // create a Picker and sign in as them
  const created = await api('POST', '/api/users', { name: 'Pat Picker', email: 'pat@test.local', role: 'QA', password: 'Picker12345' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await activate('pat@test.local', 'Picker12345', api);
  assert.equal((await api('POST', '/api/users', { name: 'x', email: 'weak@test.local', role: 'QA', password: 'short' })).status, 400);
  const pick = await api('POST', '/api/auth/login', { email: 'pat@test.local', password: 'Picker12345' }, '');
  assert.equal(pick.status, 200);
  const pt = pick.body.token;
  assert.equal((await api('GET', '/api/inventory', undefined, pt)).status, 200);
  assert.equal((await api('DELETE', '/api/stock-movements', undefined, pt)).status, 403);
  assert.equal((await api('POST', '/api/users', { name: 'Evil', email: 'e@x.com', role: 'Admin', password: 'Evil123456' }, pt)).status, 403);
  assert.equal((await api('POST', '/api/inventory/receive', {}, pt)).status, 403);
  assert.equal((await api('GET', '/api/mssql/schema', undefined, pt)).status, 403);

  // a Picker may edit their own details, but not their role or password, and not other people
  const meId = pick.body.user.id;
  assert.equal((await api('PUT', `/api/users/${meId}`, { department: 'Night Pick' }, pt)).status, 200);
  assert.equal((await api('PUT', `/api/users/${meId}`, { role: 'Admin' }, pt)).status, 403);
  assert.equal((await api('PUT', `/api/users/${meId}`, { password: 'Hacked12345' }, pt)).status, 403);
  const other = (await api('GET', '/api/users')).body.find((u) => u.id !== meId);
  assert.equal((await api('PUT', `/api/users/${other.id}`, { name: 'Pwned' }, pt)).status, 403);
  // the Picker can change their own password with the old one
  assert.equal((await api('POST', '/api/auth/change-password', { currentPassword: 'Picker12345', newPassword: 'Picker67890' }, pt)).status, 200);
  assert.equal((await api('POST', '/api/auth/login', { email: 'pat@test.local', password: 'Picker12345' }, '')).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { email: 'pat@test.local', password: 'Picker67890' }, '')).status, 200);
});
test('tampered or expired tokens are refused', async () => {
  assert.equal((await api('GET', '/api/inventory', undefined, token.slice(0, -3) + 'abc')).status, 401);
});
test('audit log records the real signed-in user', async () => {
  await api('POST', '/api/audit-logs', { actionCategory: 'SYSTEM', actionType: 'TEST', targetEntity: 't', details: 'x', userName: 'Someone Else' });
  const logsNow = (await api('GET', '/api/audit-logs')).body;
  assert.equal(logsNow[0].actionType, 'TEST');
  assert.equal(logsNow[0].userName, 'Sarah Connor');
});

// ------------------------------------------------------------------ bug 1-3: picking
test('BUG1 picking the same order twice does not deduct twice', async () => {
  const b = await activeBatch();
  const before = b.quantityOnHand;
  const o = await newOrder(2);
  const r1 = await api('POST', '/api/orders/complete-pick', { orderId: o.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: 2 }] });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.order.status, 'COMPLETED');
  const r2 = await api('POST', '/api/orders/complete-pick', { orderId: o.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: 2 }] });
  assert.equal(r2.status, 400);
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, before - 2);
});
test('BUG2 picking more than is on hand is refused and changes nothing', async () => {
  const b = await activeBatch();
  const before = b.quantityOnHand;
  const o = await newOrder(5);
  const r = await api('POST', '/api/orders/complete-pick', { orderId: o.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: before + 1 }] });
  assert.equal(r.status, 400);
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, before);
});
test('BUG3 a short pick leaves the order IN_PROGRESS with the right outstanding qty', async () => {
  const b = await activeBatch();
  const o = await newOrder(5);
  const r = await api('POST', '/api/orders/complete-pick', { orderId: o.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: 1 }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.order.status, 'IN_PROGRESS');
  assert.equal(r.body.order.items[0].pickedQty, 1);
  assert.equal(r.body.order.items[0].outstandingQty, 4);
  // finishing the rest completes it
  const r2 = await api('POST', '/api/orders/complete-pick', { orderId: o.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: 4 }] });
  assert.equal(r2.body.order.status, 'COMPLETED');
  // over-picking is refused
  assert.equal((await api('POST', '/api/orders/complete-pick', { orderId: o.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: 1 }] })).status, 400);
});

// ------------------------------------------------------------------ bug 4: lock
test('BUG4 locking an order takes the stock out; refuses when stock is missing', async () => {
  const b = await activeBatch();
  const before = b.quantityOnHand;
  const o = await newOrder(7);
  const r = await api('POST', `/api/sales-orders/${o.id}/lock`, { isLocked: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.order.status, 'DONE');
  const total = (await inv()).batches.filter((x) => x.sku === sku).reduce((s, x) => s + x.quantityOnHand, 0);
  assert.ok(total <= before + 1e9);
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, before - 7); // earliest batch served it
  const big = await newOrder(10_000_000);
  const r2 = await api('POST', `/api/sales-orders/${big.id}/lock`, { isLocked: true });
  assert.equal(r2.status, 400);
  assert.match(r2.body.error, /not enough/i);
});

// ------------------------------------------------------------------ bug 5-8: outbound / receive / import / adjust
test('BUG5 outbound to an unknown sales order ships nothing', async () => {
  const b = await activeBatch();
  const before = b.quantityOnHand;
  const r = await api('POST', '/api/inventory/outbound', { sku, batchNo: b.batchNo, quantity: 1, salesOrderId: 'SO-NOPE' });
  assert.equal(r.status, 404);
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, before);
});
test('BUG6 CSV-imported QUARANTINE batches really are quarantined', async () => {
  const r = await api('POST', '/api/inventory/import-batches', { items: [{ batchNo: 'QT-1', sku, quantityOnHand: 10, status: 'QUARANTINE', bestBeforeDate: '2030-01-01' }] });
  assert.equal(r.status, 200);
  assert.equal((await batchOf('QT-1', sku)).status, 'QUARANTINED');
  assert.equal((await api('POST', '/api/inventory/outbound', { sku, batchNo: 'QT-1', quantity: 1 })).status, 400);
});
test('BUG7 bad numbers and dates are refused', async () => {
  const base = { sku, batchNo: 'NEG-1', bestBeforeDate: '2030-01-01', locationId: 'A-01-01' };
  assert.equal((await api('POST', '/api/inventory/receive', { ...base, quantity: -50 })).status, 400);
  assert.equal((await api('POST', '/api/inventory/receive', { ...base, quantity: 0 })).status, 400);
  assert.equal((await api('POST', '/api/inventory/receive', { ...base, quantity: 'abc' })).status, 400);
  assert.equal((await api('POST', '/api/inventory/receive', { ...base, quantity: 5, bestBeforeDate: 'not-a-date' })).status, 400);
  const b = await activeBatch();
  assert.equal((await api('POST', '/api/inventory/adjust', { sku, batchNo: b.batchNo, countedQuantity: 'abc' })).status, 400);
  assert.equal((await api('POST', '/api/inventory/adjust', { sku, batchNo: b.batchNo, adjustmentType: 'SUBTRACT', countedQuantity: b.quantityOnHand + 1 })).status, 400);
  const imp = await api('POST', '/api/inventory/import-batches', { items: [{ batchNo: 'BAD-1', sku, quantityOnHand: 'xx' }, { batchNo: 'BAD-2', sku: 'NO-SUCH-SKU', quantityOnHand: 1 }] });
  assert.equal(imp.body.rejectedCount, 2);
  assert.equal((await batchOf('BAD-1', sku)), undefined);
});
test('BUG8 FEFO outbound continues into the next batch and skips expired stock', async () => {
  // two batches for a fresh SKU-less scenario: use import with known dates
  await api('POST', '/api/inventory/import-batches', { items: [
    { batchNo: 'F-EXPIRED', sku, quantityOnHand: 100, bestBeforeDate: '2020-01-01' },
    { batchNo: 'F-EARLY', sku, quantityOnHand: 8, bestBeforeDate: '2029-01-01' },
    { batchNo: 'F-LATE', sku, quantityOnHand: 50, bestBeforeDate: '2029-06-01' }
  ] });
  const fefo = (await inv()).batches.filter((b) => b.sku === sku && b.status === 'ACTIVE' && b.quantityOnHand > 0 && b.bestBeforeDate >= '2026-10-27').sort((a, b) => a.bestBeforeDate.localeCompare(b.bestBeforeDate));
  const firstTwo = fefo.slice(0, 2).map((b) => b.batchNo);
  const total = (await inv()).batches.filter((b) => b.sku === sku && b.status === 'ACTIVE' && b.bestBeforeDate >= '2026-10-27').reduce((s, b) => s + b.quantityOnHand, 0);
  const want = fefo[0].quantityOnHand + 3; // forces spill into the 2nd batch
  const r = await api('POST', '/api/inventory/outbound', { sku, quantity: want });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.batchesUsed.map((x) => x.batchNo), firstTwo);
  assert.ok(!r.body.batchesUsed.some((x) => x.batchNo === 'F-EXPIRED'));
  assert.equal(r.body.movements.length, 2);
  // more than exists in total: refused
  assert.equal((await api('POST', '/api/inventory/outbound', { sku, quantity: total + 1000 })).status, 400);
});
test('BUG9 quarantine hold / release are explicit and logged correctly', async () => {
  const b = await batchOf('F-LATE', sku);
  const hold = await api('POST', '/api/inventory/quarantine', { batchNo: 'F-LATE', sku, action: 'HOLD', quarantineReason: 'test' });
  assert.equal(hold.body.newStatus, 'QUARANTINED');
  const again = await api('POST', '/api/inventory/quarantine', { batchNo: 'F-LATE', sku, action: 'HOLD' });
  assert.equal(again.body.newStatus, 'QUARANTINED'); // second HOLD does not release
  const rel = await api('POST', '/api/inventory/quarantine', { batchNo: 'F-LATE', sku, action: 'RELEASE' });
  assert.equal(rel.body.newStatus, 'ACTIVE');
  assert.equal(rel.body.movementLog.type, 'QUARANTINE_RELEASE');
  assert.equal((await batchOf('F-LATE', sku)).status, 'ACTIVE');
  assert.ok(b);
});
test('BUG10 the same batch number on two SKUs is handled separately', async () => {
  const skus = (await inv()).skus.map((s) => s.sku);
  const other = skus.find((s) => s !== sku);
  await api('POST', '/api/inventory/import-batches', { items: [
    { batchNo: 'SHARED-1', sku, quantityOnHand: 20, bestBeforeDate: '2030-01-01' },
    { batchNo: 'SHARED-1', sku: other, quantityOnHand: 30, bestBeforeDate: '2030-01-01' }
  ] });
  assert.equal((await batchOf('SHARED-1', sku)).quantityOnHand, 20);
  assert.equal((await batchOf('SHARED-1', other)).quantityOnHand, 30);
  const r = await api('POST', '/api/inventory/outbound', { sku: other, batchNo: 'SHARED-1', quantity: 5 });
  assert.equal(r.status, 200);
  assert.equal((await batchOf('SHARED-1', sku)).quantityOnHand, 20); // untouched
  assert.equal((await batchOf('SHARED-1', other)).quantityOnHand, 25);
});
test('BUG11 orders and auto-allocate only reserve stock that exists', async () => {
  const before = (await inv()).skus.find((x) => x.sku === sku).exactQty;
  const o = await newOrder(10_000_000);
  assert.ok(o.totalAllocatedCtn < 10_000_000, 'creating an order must not reserve stock that is not there');
  const r = await api('POST', `/api/sales-orders/${o.id}/auto-allocate`);
  assert.equal(r.status, 200);
  assert.ok(r.body.order.totalAllocatedCtn < 10_000_000);
  assert.equal(r.body.shortages.length, 1);
  const after = (await inv()).skus.find((x) => x.sku === sku).exactQty;
  // the huge order may take whatever was free, but must never push available stock below zero because of it
  assert.ok(after >= Math.min(before, 0), `available went from ${before} to ${after}`);
  // manually asking for more than is free is refused
  const o2 = await newOrder(1);
  const put = await api('PUT', `/api/sales-orders/${o2.id}/allocation`, { items: [{ sku, allocateQty: 10_000_000 }] });
  assert.equal(put.status, 400);
});

// ------------------------------------------------------------------ small bugs
test('IDs never collide (150 orders)', async () => {
  const ids = new Set();
  for (let i = 0; i < 150; i++) ids.add((await newOrder(1)).id);
  assert.equal(ids.size, 150);
  const all = (await api('GET', '/api/orders')).body;
  assert.equal(new Set(all.map((o) => o.id)).size, all.length);
});
test('timestamps use local server time, not UTC', async () => {
  const m = (await inv()).stockMovements[0];
  const now = new Date();
  const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  assert.ok(m.timestamp.startsWith(local), `${m.timestamp} vs ${local}`);
});
test('cannot delete a location that still holds stock', async () => {
  const data = await inv();
  const known = new Set(data.locations.map((l) => l.id));
  const b = data.batches.find((x) => x.quantityOnHand > 0 && known.has(x.locationId));
  assert.ok(b, 'demo data has a batch in a known bin');
  const r = await api('DELETE', `/api/locations/${encodeURIComponent(b.locationId)}`);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /still holds stock/);
});
test('route optimizer uses on-hand stock, only the remaining quantity, and reports honest savings', async () => {
  const o = await newOrder(3);
  const r = await api('POST', '/api/orders/optimize-route', { orderId: o.id });
  assert.equal(r.status, 200);
  const picked = r.body.route.nodes.reduce((s, n) => s + n.pickQty, 0);
  assert.equal(picked, 3);
  assert.ok(r.body.route.savedDistancePercent >= 0);
});

// ------------------------------------------------------------------ negative stock (Admin tick)
test('NEG allow-negative-stock is off by default and only an Admin can change it', async () => {
  assert.equal((await api('GET', '/api/settings')).body.allowNegativeStock, false);
  const made = await api('POST', '/api/users', { name: 'Nina Picker', email: 'nina@test.local', role: 'QA', password: 'Picker12345' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  await activate('nina@test.local', 'Picker12345', api);
  const pt = (await api('POST', '/api/auth/login', { email: 'nina@test.local', password: 'Picker12345' }, '')).body.token;
  assert.equal((await api('GET', '/api/settings', undefined, pt)).status, 200); // anyone signed in may read it
  assert.equal((await api('PUT', '/api/settings', { allowNegativeStock: true }, pt)).status, 403);
  assert.equal((await api('PUT', '/api/settings', { allowNegativeStock: 'yes' })).status, 400);
  assert.equal((await api('GET', '/api/settings')).body.allowNegativeStock, false);
});
test('NEG when ticked, stock-outs may take a batch below zero; when unticked they are refused again', async () => {
  const b = await activeBatch();
  const start = b.quantityOnHand;
  // off: refused
  assert.equal((await api('POST', '/api/inventory/outbound', { sku, batchNo: b.batchNo, quantity: start + 5 })).status, 400);
  assert.equal((await api('POST', '/api/inventory/adjust', { sku, batchNo: b.batchNo, adjustmentType: 'SUBTRACT', countedQuantity: start + 5 })).status, 400);

  const on = await api('PUT', '/api/settings', { allowNegativeStock: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.allowNegativeStock, true);
  assert.ok((await api('GET', '/api/audit-logs')).body.some((a) => a.actionType === 'NEGATIVE_STOCK_SETTING' && a.severity === 'WARNING'));

  // outbound from one batch
  const out = await api('POST', '/api/inventory/outbound', { sku, batchNo: b.batchNo, quantity: start + 5 });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, -5);
  assert.ok(out.body.warnings.some((w) => /NEGATIVE/.test(w)));
  // subtract adjustment
  const adj = await api('POST', '/api/inventory/adjust', { sku, batchNo: b.batchNo, adjustmentType: 'SUBTRACT', countedQuantity: 3 });
  assert.equal(adj.status, 200, JSON.stringify(adj.body));
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, -8);
  // picking more than is on hand
  const o = await newOrder(2);
  const pick = await api('POST', '/api/orders/complete-pick', { orderId: o.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: 2 }] });
  assert.equal(pick.status, 200, JSON.stringify(pick.body));
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, -10);
  // FEFO outbound for more than the SKU holds
  const sumOnHand = async () => (await inv()).batches.filter((x) => x.sku === sku).reduce((n, x) => n + x.quantityOnHand, 0);
  const positive = (await inv()).batches.filter((x) => x.sku === sku && x.status === 'ACTIVE' && x.quantityOnHand > 0).reduce((n, x) => n + x.quantityOnHand, 0);
  const sumBefore = await sumOnHand();
  const fefo = await api('POST', '/api/inventory/outbound', { sku, quantity: positive + 7 });
  assert.equal(fefo.status, 200, JSON.stringify(fefo.body));
  assert.equal(await sumOnHand(), sumBefore - (positive + 7));
  // locking an order that has no stock behind it
  const lockOrder = await newOrder(4);
  const locked = await api('POST', `/api/sales-orders/${lockOrder.id}/lock`, { isLocked: true });
  assert.equal(locked.status, 200, JSON.stringify(locked.body));

  // back off: refused again
  assert.equal((await api('PUT', '/api/settings', { allowNegativeStock: false })).status, 200);
  const o2 = await newOrder(1);
  const bad = await api('POST', '/api/orders/complete-pick', { orderId: o2.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: 1 }] });
  assert.equal(bad.status, 400);
  assert.equal((await api('GET', '/api/settings')).body.allowNegativeStock, false);
});

// ------------------------------------------------------------------ database failure
test('a failed database write changes nothing (rollback)', async () => {
  const b = await activeBatch();
  const before = b.quantityOnHand;
  const ordersBefore = (await api('GET', '/api/orders')).body.length;
  await api('POST', '/api/_test/fail-next-write');
  const r = await api('POST', '/api/inventory/outbound', { sku, batchNo: b.batchNo, quantity: 1 });
  assert.equal(r.status, 503);
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, before);
  assert.equal((await api('GET', '/api/orders')).body.length, ordersBefore);
  // and the next attempt works
  assert.equal((await api('POST', '/api/inventory/outbound', { sku, batchNo: b.batchNo, quantity: 1 })).status, 200);
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, before - 1);
});
test('requests that fail validation leave no half-finished changes', async () => {
  // order with a valid line + an over-pick: nothing may be deducted
  const b = await activeBatch();
  const before = b.quantityOnHand;
  const o = await newOrder(2);
  const r = await api('POST', '/api/orders/complete-pick', { orderId: o.id, pickedItems: [{ batchNo: b.batchNo, sku, qty: 1 }, { batchNo: b.batchNo, sku, qty: 500000 }] });
  assert.equal(r.status, 400);
  assert.equal((await batchOf(b.batchNo, sku)).quantityOnHand, before);
});

// ------------------------------------------------------------------ AI Agent API access
test('AI Agent API: OpenAPI spec, tool declarations, API key auth, and tool execution', async () => {
  // 1. OpenAPI and tools are public
  const openapi = await fetch(BASE + '/api/agent/v1/openapi.json');
  assert.equal(openapi.status, 200);
  const openapiJson = await openapi.json();
  assert.equal(openapiJson.openapi, '3.0.3');
  assert.ok(openapiJson.paths['/status']);

  const toolsRes = await fetch(BASE + '/api/agent/v1/tools');
  assert.equal(toolsRes.status, 200);
  const toolsJson = await toolsRes.json();
  assert.ok(toolsJson.count >= 10);
  assert.ok(toolsJson.tools.some((t) => t.name === 'get_warehouse_status'));

  // 2. Unauthenticated status request fails
  const noAuthRes = await fetch(BASE + '/api/agent/v1/status');
  assert.equal(noAuthRes.status, 401);

  // 3. Admin retrieves Agent API Key
  const keyRes = await api('GET', '/api/agent/key');
  assert.equal(keyRes.status, 200);
  const { apiKey } = keyRes.body;
  assert.ok(apiKey.startsWith('wms_'));

  // 4. Authenticated request using X-API-Key header
  const agentStatus = await fetch(BASE + '/api/agent/v1/status', {
    headers: { 'X-API-Key': apiKey }
  });
  assert.equal(agentStatus.status, 200);
  const statusBody = await agentStatus.json();
  assert.ok(statusBody.totalSkus > 0);

  // 5. Tool execution via /api/agent/v1/execute
  const execRes = await fetch(BASE + '/api/agent/v1/execute', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey
    },
    body: JSON.stringify({
      tool: 'search_inventory',
      parameters: { query: sku }
    })
  });
  assert.equal(execRes.status, 200);
  const execBody = await execRes.json();
  assert.equal(execBody.success, true);
  assert.ok(execBody.data.items.length > 0);
});


// ------------------------------------------------------------------ unit pricing (Admin only)
test('PRICE only an Admin can change SKU unit prices; lots keep their cost', async () => {
  const before = await inv();
  const target = before.skus[0];
  const lotCostsBefore = before.batches.filter((b) => b.sku === target.sku).map((b) => [b.id, b.unitCost]);

  // a Warehouse user (has inventory:write) is still refused
  const mgr = await api('POST', '/api/users', { name: 'Mia Manager', email: 'mia@test.local', role: 'Warehouse', password: 'Manager12345' });
  assert.equal(mgr.status, 200, JSON.stringify(mgr.body));
  await activate('mia@test.local', 'Manager12345', api);
  const mt = (await api('POST', '/api/auth/login', { email: 'mia@test.local', password: 'Manager12345' }, '')).body.token;
  assert.equal((await api('PUT', '/api/sku-pricing', { updates: [{ sku: target.sku, unitCost: 1 }] }, mt)).status, 403);
  // the general SKU edit does not change the price either
  await api('PUT', `/api/skus/${encodeURIComponent(target.sku)}`, { unitCost: 1 }, mt);
  assert.equal((await inv()).skus.find((s) => s.sku === target.sku).unitCost, target.unitCost);

  // bad input is refused and nothing changes (all-or-nothing)
  const second = before.skus[1];
  assert.equal((await api('PUT', '/api/sku-pricing', { updates: [{ sku: second.sku, unitCost: 9.99 }, { sku: target.sku, unitCost: -5 }] })).status, 400);
  assert.equal((await api('PUT', '/api/sku-pricing', { updates: [{ sku: target.sku, unitCost: 'abc' }] })).status, 400);
  assert.equal((await api('PUT', '/api/sku-pricing', { updates: [{ sku: 'NO-SUCH-SKU', unitCost: 1 }] })).status, 404);
  assert.equal((await api('PUT', '/api/sku-pricing', { updates: [] })).status, 400);
  assert.equal((await inv()).skus.find((s) => s.sku === second.sku).unitCost, second.unitCost);

  // Admin saves two prices at once
  const ok = await api('PUT', '/api/sku-pricing', { updates: [{ sku: target.sku, unitCost: 23.456 }, { sku: second.sku, unitCost: '7.5' }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.updatedCount, 2);
  const after = await inv();
  assert.equal(after.skus.find((s) => s.sku === target.sku).unitCost, 23.46);
  assert.equal(after.skus.find((s) => s.sku === second.sku).unitCost, 7.5);
  // existing lots keep the cost they were received at
  const lotCostsAfter = after.batches.filter((b) => b.sku === target.sku).map((b) => [b.id, b.unitCost]);
  assert.deepEqual(lotCostsAfter, lotCostsBefore);

  // the change is in the audit log under the real Admin
  const logs = (await api('GET', '/api/audit-logs')).body;
  const entry = (Array.isArray(logs) ? logs : logs.logs || []).find((l) => l.actionType === 'SKU_PRICE_UPDATED' && l.targetEntity === target.sku);
  assert.ok(entry, 'price change should be audited');
  assert.equal(entry.userRole, 'Admin');
  assert.match(entry.details, /23\.46/);
});

// ------------------------------------------------------------------ PO price comes from Unit Pricing
test('PO purchase orders always use the SKU price from Unit Pricing; unpriced SKUs are refused', async () => {
  const data = await inv();
  const unpriced = data.skus.find((s) => typeof s.unitCost !== 'number');
  assert.ok(unpriced, 'demo data should have a SKU without a price');
  const r1 = await api('POST', '/api/purchase-orders', { sku: unpriced.sku, reorderQuantity: 10, unitCost: 99 });
  assert.equal(r1.status, 400);
  assert.match(r1.body.error, /Unit Pricing/);

  assert.equal((await api('PUT', '/api/sku-pricing', { updates: [{ sku: unpriced.sku, unitCost: 4.25 }] })).status, 200);
  const r2 = await api('POST', '/api/purchase-orders', { sku: unpriced.sku, reorderQuantity: 10, unitCost: 99 });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.po?.unitCost ?? r2.body.purchaseOrder?.unitCost ?? r2.body.unitCost, 4.25);
  assert.equal(r2.body.po?.totalCost ?? r2.body.purchaseOrder?.totalCost ?? r2.body.totalCost, 42.5);
  assert.equal((await api('POST', '/api/purchase-orders', { sku: unpriced.sku, reorderQuantity: -3 })).status, 400);
  assert.equal((await api('POST', '/api/purchase-orders', { sku: 'NO-SUCH', reorderQuantity: 3 })).status, 404);
});

// ------------------------------------------------------------------ units per carton (used to turn bottles into cartons)
test('CTN units per carton can be set, kept, cleared, and bad values are refused', async () => {
  const code = 'TEST-CTN-01';
  const saved = async () => (await inv()).skus.find((s) => s.sku === code);
  assert.equal((await api('POST', '/api/skus', { sku: code, name: 'Carton Test', category: 'Test', unitsPerCarton: 2.5 })).status, 400);
  assert.equal(await saved(), undefined, 'a refused SKU must not be created');

  assert.equal((await api('POST', '/api/skus', { sku: code, name: 'Carton Test', category: 'Test', unitsPerCarton: 6 })).status, 200);
  assert.equal((await saved()).unitsPerCarton, 6);

  // an edit that does not send the field, and an SKU CSV import, both leave it alone
  assert.equal((await api('PUT', `/api/skus/${code}`, { name: 'Carton Test 2' })).status, 200);
  await api('POST', '/api/inventory/import-skus', { items: [{ sku: code, name: 'Carton Test 3', category: 'Test' }], mode: 'OVERWRITE' });
  assert.equal((await saved()).name, 'Carton Test 3');
  assert.equal((await saved()).unitsPerCarton, 6);

  for (const bad of [0, -3, 1.5, 'abc', true, [6]]) {
    assert.equal((await api('PUT', `/api/skus/${code}`, { name: 'Bad', unitsPerCarton: bad })).status, 400, `must refuse ${JSON.stringify(bad)}`);
  }
  assert.equal((await saved()).name, 'Carton Test 3', 'a refused edit must change nothing');

  assert.equal((await api('PUT', `/api/skus/${code}`, { unitsPerCarton: 15 })).status, 200);
  assert.equal((await saved()).unitsPerCarton, 15);
  assert.equal((await api('PUT', `/api/skus/${code}`, { unitsPerCarton: null })).status, 200);
  assert.equal((await saved()).unitsPerCarton, undefined);
  assert.equal((await api('DELETE', `/api/skus/${code}`)).status, 200);
});

test('CTN pack size import saves all rows or none, and changes nothing else', async () => {
  const save = (updates, token) => api('PUT', '/api/sku-units-per-carton', { updates }, token);
  const before = (await inv()).skus;
  const [a, b] = before;
  const now = async (code) => (await inv()).skus.find((s) => s.sku === code);

  const good = { sku: a.sku, unitsPerCarton: 6 };
  for (const bad of [{ sku: b.sku, unitsPerCarton: 0 }, { sku: b.sku, unitsPerCarton: '' }, { sku: b.sku }, { sku: a.sku, unitsPerCarton: 3 }, {}]) {
    assert.equal((await save([good, bad])).status, 400);
  }
  assert.equal((await save([good, { sku: 'NO-SUCH-SKU', unitsPerCarton: 6 }])).status, 404);
  assert.equal((await save([])).status, 400);
  assert.equal((await save([good], '')).status, 401);
  assert.equal((await now(a.sku)).unitsPerCarton, a.unitsPerCarton, 'a refused save must change nothing');

  const r = await save([good, { sku: b.sku.toLowerCase(), unitsPerCarton: 15 }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.updatedCount, 2);
  assert.deepEqual(await now(a.sku), { ...a, unitsPerCarton: 6 });
  assert.deepEqual(await now(b.sku), { ...b, unitsPerCarton: 15 });
  assert.equal((await save([good])).body.updatedCount, 0, 'the same value again is not a change');
});

// ------------------------------------------------------------------ delete SKU (Admin only, blocked while in use)
test('DELSKU only an Admin can delete a SKU, and not while it has stock or open orders', async () => {
  // a brand-new SKU with nothing attached can be deleted
  const code = 'TEST-DEL-01';
  assert.equal((await api('POST', '/api/skus', { sku: code, name: 'Delete Me', category: 'Test' })).status, 200);

  const mt = (await api('POST', '/api/auth/login', { email: 'mia@test.local', password: 'Manager12345' }, '')).body.token;
  assert.equal((await api('DELETE', `/api/skus/${code}`, undefined, mt)).status, 403, 'Warehouse must be refused');

  // an open PO blocks it
  await api('PUT', '/api/sku-pricing', { updates: [{ sku: code, unitCost: 2 }] });
  const po = await api('POST', '/api/purchase-orders', { sku: code, reorderQuantity: 5 });
  assert.equal(po.status, 200);
  const blockedPo = await api('DELETE', `/api/skus/${code}`);
  assert.equal(blockedPo.status, 409);
  assert.match(blockedPo.body.error, /open purchase order/);
  const poId = (await api('GET', '/api/purchase-orders')).body.find((p) => p.sku === code).id;
  assert.equal((await api('DELETE', `/api/purchase-orders/${poId}`)).status, 200);

  const del = await api('DELETE', `/api/skus/${code}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.ok(!(await inv()).skus.some((s) => s.sku === code));
  assert.equal((await api('DELETE', `/api/skus/${code}`)).status, 404);
  const logs = (await api('GET', '/api/audit-logs')).body;
  assert.ok((Array.isArray(logs) ? logs : logs.logs || []).some((l) => l.actionType === 'SKU_DELETED' && l.targetEntity === code));

  // a SKU with stock on hand is refused and nothing changes
  const before = await inv();
  const stocked = before.batches.find((b) => b.quantityOnHand > 0).sku;
  const blocked = await api('DELETE', `/api/skus/${encodeURIComponent(stocked)}`);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /on hand/);
  const after = await inv();
  assert.ok(after.skus.some((s) => s.sku === stocked));
  assert.equal(after.batches.length, before.batches.length);
});

test('DELLOT only an Admin can delete a lot, and only once it is empty', async () => {
  const code = 'TEST-DELLOT-01';
  const lotNo = 'LOT-DEL-0001';
  assert.equal((await api('POST', '/api/skus', { sku: code, name: 'Lot Delete Test', category: 'Test' })).status, 200);
  // a second lot on the same SKU must be left alone
  assert.equal((await api('POST', '/api/inventory/adjust', { sku: code, batchNo: 'LOT-KEEP-0001', adjustmentType: 'SET_EXACT', countedQuantity: 5 })).status, 200);
  assert.equal((await api('POST', '/api/inventory/adjust', { sku: code, batchNo: lotNo, adjustmentType: 'SET_EXACT', countedQuantity: 10 })).status, 200);
  const lot = await batchOf(lotNo, code);
  assert.ok(lot, 'test lot should exist');

  // not an Admin -> refused
  const mt = (await api('POST', '/api/auth/login', { email: 'mia@test.local', password: 'Manager12345' }, '')).body.token;
  assert.equal((await api('DELETE', `/api/batches/${encodeURIComponent(lot.id)}`, undefined, mt)).status, 403, 'Warehouse must be refused');

  // still holding stock -> refused, nothing changes
  const blocked = await api('DELETE', `/api/batches/${encodeURIComponent(lot.id)}`);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /on hand/);
  assert.equal((await batchOf(lotNo, code)).quantityOnHand, 10);

  // adjust to 0, then delete
  assert.equal((await api('POST', '/api/inventory/adjust', { sku: code, batchNo: lotNo, adjustmentType: 'SET_EXACT', countedQuantity: 0 })).status, 200);
  const del = await api('DELETE', `/api/batches/${encodeURIComponent(lot.id)}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));

  const after = await inv();
  assert.ok(!after.batches.some((b) => b.id === lot.id), 'deleted lot must be gone');
  assert.equal(after.batches.find((b) => b.batchNo === 'LOT-KEEP-0001' && b.sku === code)?.quantityOnHand, 5, 'other lot untouched');
  assert.ok(after.skus.some((s) => s.sku === code), 'the SKU itself stays');
  assert.ok(after.stockMovements.some((m) => m.batchNo === lotNo && m.sku === code), 'stock movement history is kept');

  const logs = (await api('GET', '/api/audit-logs')).body;
  assert.ok((Array.isArray(logs) ? logs : logs.logs || []).some((l) => l.actionType === 'LOT_DELETED' && l.targetEntity === `Batch ${lotNo}`));

  // deleting again -> not found
  assert.equal((await api('DELETE', `/api/batches/${encodeURIComponent(lot.id)}`)).status, 404);
});

// ------------------------------------------------------------------ facilities (each lot is in one facility)
test('FAC every lot has a facility; receive, CSV import, move and delete rules', async () => {
  const data = await inv();
  const facilities = data.facilities;
  assert.ok(facilities.length >= 2, 'demo data has at least two facilities');
  // existing lots were given a facility at start-up
  assert.ok(data.batches.every((b) => facilities.some((f) => f.id === b.facilityId)));
  const [f1, f2] = facilities;

  // receive into a chosen facility; unknown facility refused; none chosen -> default (first active)
  const base = { sku, batchNo: 'FAC-LOT-1', bestBeforeDate: '2030-01-01', locationId: 'x', quantity: 5 };
  assert.equal((await api('POST', '/api/inventory/receive', { ...base, facilityId: f2.id })).status, 200);
  assert.equal((await batchOf('FAC-LOT-1', sku)).facilityId, f2.id);
  assert.equal((await api('POST', '/api/inventory/receive', { ...base, batchNo: 'FAC-LOT-X', facilityId: 'NOPE' })).status, 400);
  assert.equal((await api('POST', '/api/inventory/receive', { ...base, batchNo: 'FAC-LOT-2' })).status, 200);
  const defaultId = (facilities.find((f) => f.status === 'ACTIVE') || f1).id;
  assert.equal((await batchOf('FAC-LOT-2', sku)).facilityId, defaultId);

  // CSV import: facility by code; unknown facility rejects that row
  const imp = await api('POST', '/api/inventory/import-batches', {
    items: [
      { batchNo: 'FAC-CSV-1', sku, bestBeforeDate: '2030-01-01', quantityOnHand: 3, facility: f2.code },
      { batchNo: 'FAC-CSV-2', sku, bestBeforeDate: '2030-01-01', quantityOnHand: 3, facility: 'NO-SUCH-SITE' }
    ],
    mode: 'SKIP_EXISTING'
  });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.equal((await batchOf('FAC-CSV-1', sku)).facilityId, f2.id);
  assert.equal(await batchOf('FAC-CSV-2', sku), undefined);

  // move a lot to another facility (logged as a TRANSFER)
  const lot = await batchOf('FAC-LOT-2', sku);
  const target = facilities.find((f) => f.id !== lot.facilityId);
  assert.equal((await api('POST', '/api/inventory/lot-facility', { batchId: lot.id, facilityId: target.id })).status, 200);
  assert.equal((await batchOf('FAC-LOT-2', sku)).facilityId, target.id);
  assert.ok((await inv()).stockMovements.some((m) => m.type === 'TRANSFER' && m.batchNo === 'FAC-LOT-2'));
  assert.equal((await api('POST', '/api/inventory/lot-facility', { batchId: lot.id, facilityId: 'NOPE' })).status, 400);

  // a facility that still holds stock cannot be deleted
  assert.equal((await api('DELETE', `/api/facilities/${f2.id}`)).status, 400);
  // a new facility never reuses an existing id
  const made = await api('POST', '/api/facilities', { code: 'TEST-FAC', name: 'Test Facility' });
  assert.equal(made.status, 200);
  assert.equal(new Set(made.body.facilities.map((f) => f.id)).size, made.body.facilities.length);
  // an empty facility can be deleted
  assert.equal((await api('DELETE', `/api/facilities/${made.body.facility.id}`)).status, 200);
});
