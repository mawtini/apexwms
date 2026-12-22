// Roles: one-time rename of the old standard roles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameOldRoles } from '../server/auth';

test('old role names are renamed in the role list and on users, keeping their permissions and order', () => {
  const perms = {
    Admin: ['inventory:read', 'settings:manage'],
    'Warehouse Manager': ['inventory:read', 'quarantine:manage'],
    Picker: ['orders:pick'],
    Receiver: ['inbound:receive']
  } as any;
  const users = [{ role: 'Admin' }, { role: 'Warehouse Manager' }, { role: 'Picker' }, { role: 'Receiver' }, { role: 'Receiver' }];
  const out = renameOldRoles(perms, users);
  assert.deepEqual(Object.keys(out.perms), ['Admin', 'Warehouse', 'QA', 'Operation']);
  assert.deepEqual(out.perms.Warehouse, ['inventory:read', 'quarantine:manage']);
  assert.deepEqual(out.perms.QA, ['orders:pick']);
  assert.deepEqual(out.perms.Operation, ['inbound:receive']);
  assert.deepEqual(users.map((u) => u.role), ['Admin', 'Warehouse', 'QA', 'Operation', 'Operation']);
  assert.equal(out.renamedUsers, 4);
});

test('renaming twice changes nothing more', () => {
  const users = [{ role: 'Warehouse' }, { role: 'QA' }];
  const out = renameOldRoles({ Admin: [], Warehouse: [], QA: [], Operation: [] } as any, users);
  assert.equal(out.renamedUsers, 0);
  assert.deepEqual(Object.keys(out.perms), ['Admin', 'Warehouse', 'QA', 'Operation']);
});
