import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findExactSku, searchSkus } from '../src/utils/skuSearch';

const skus = [
  { sku: 'CG-PASTE-02', name: 'Curry Paste', barcode: '955002' },
  { sku: 'CG-SAUCE-01', name: 'Chilli Sauce 500g', barcode: '955001' },
  { sku: 'CG-SAUCE-010', name: 'Chilli Sauce 1kg', barcode: '955010' },
  { sku: 'X-1', name: 'Twin', barcode: '' },
  { sku: 'X-2', name: 'Twin', barcode: '' }
];
const codes = (text: string) => searchSkus(skus, text).map((s) => s.sku);

test('product search looks in code and name, in any letter case and word order', () => {
  assert.deepEqual(codes('sauce'), ['CG-SAUCE-01', 'CG-SAUCE-010']);
  assert.deepEqual(codes('1KG chilli'), ['CG-SAUCE-010']);
  assert.deepEqual(codes('zzz'), []);
  assert.equal(codes('  ').length, skus.length);
});

test('only text that names exactly one product counts as chosen', () => {
  assert.equal(findExactSku(skus, ' cg-sauce-01 ')?.sku, 'CG-SAUCE-01');
  assert.equal(findExactSku(skus, '955010')?.sku, 'CG-SAUCE-010');
  assert.equal(findExactSku(skus, 'curry paste')?.sku, 'CG-PASTE-02');
  assert.equal(findExactSku(skus, 'CG-SAUCE'), undefined);
  assert.equal(findExactSku(skus, 'Twin'), undefined);
  assert.equal(findExactSku(skus, ''), undefined);
});
