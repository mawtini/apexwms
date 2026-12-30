// Import Order (CSV): reading the file, finding the product and turning bottles into cartons.
// Run with:  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCsv, findExisting, matchCustomer, matchSku, nextSalesOrderNo, parseCells, parseOrders, toCartons, toNumber } from '../src/utils/orderImport';
import { parsePackSizes, readPackSize } from '../src/utils/packSizeImport';

const CUSTOMER_PO = `,PO JANUARY 2027,,,,
,TEST COFFEE SDN BHD,,,,DELIVERY (CTN)
,PO171226,,,,DATE :
,Item Desc,UOM,QTY,CTN,IN
,CATCHER CREME CHOCOLATE,BAG,300,50,
,CATCHER CLASSIC CHOCOLATE,BAG,,,
,CATCHER GOURMET CARAMEL SAUCE - 2L,BTL,"1,200",400,
,*ORDER FOR JANUARY 2027,,,,
,By : Somebody,,,,

,TEST COFFEE SDN BHD,,,,
,PO291226,,,,
,Item Desc,UOM,QTY,CTN,
,CATCHER GOURMET EARL GREY SAUCE - 2L,BTL,60,10,
`;

const SHEET_HEAD = 'Date,Sales Order NO.,PO Number,CUSTOMER ,PRODUCT DESCRIPTION,PRODUCT CODE,Order QTY (CTN),ALLOCATE QTY,FULLFILLMENT,REMARK,STATUS,OUTSTANDING\n';

const skus = [
  { sku: 'ML121101', name: 'Catcher Gourmet Crème Chocolate', unitsPerCarton: 6 },
  { sku: 'ML121109', name: 'Catcher Gourmet Crème Yogurt Mix', unitsPerCarton: 6 },
  { sku: 'ML221102', name: 'Catcher Gourmet Caramel Sauce 2.0Ltr', unitsPerCarton: 3 },
  { sku: 'ML241102', name: 'Catcher Gourmet Caramel Sauce 500ml', unitsPerCarton: 15 },
  { sku: 'ML251101', name: 'Catcher Gourmet Strawberry Fruity Sauce', unitsPerCarton: 6 },
  { sku: 'ML251101-1', name: 'Catcher Gourmet Strawberry Fruity Sauce (New Recipe)', unitsPerCarton: 6 },
  { sku: 'ML261102', name: 'Catcher Caramel Flavoured Syrup ', unitsPerCarton: 6 },
  { sku: 'ML281102', name: 'Catcher Caramel Flavoured Syrup 300ML', unitsPerCarton: 12 }
];
const match = (description: string, code = '', own = false) => matchSku({ code, description }, skus, own);
const cartons = (qtyText: string, uom: string, ctnText = '', perCarton?: number) =>
  toCartons({ qtyText, uom, ctnText, qty: toNumber(qtyText), ctn: toNumber(ctnText) }, perCarton);

test('a customer PO file: two POs in one file, products without a quantity are skipped', () => {
  const { orders } = parseOrders(CUSTOMER_PO);
  assert.deepEqual(orders.map((o) => [o.poNumber, o.customerName, o.lines.length]), [
    ['PO171226', 'TEST COFFEE SDN BHD', 2],
    ['PO291226', 'TEST COFFEE SDN BHD', 1]
  ]);
  assert.equal(orders[0].lines[1].qty, 1200);
  assert.equal(orders[0].lines[1].ctn, 400);
  assert.equal(orders[0].remark, 'ORDER FOR JANUARY 2027');
});

test('the Sales Order sheet: empty cells mean "same as above", unused rows are ignored', () => {
  const { orders, notes } = parseOrders(
    SHEET_HEAD +
      '17/12/2026,SO-20261217-20,PO-1,A SDN BHD,Caramel,ML221102,0,0,0,,TRUE,0\n' + // details on a zero row are kept
      ',,,,Caramel,ML221102,40,,0,1x,TRUE,40\n' +
      ',,PO-2,,Choc,ML121101,25,,0,,TRUE,25\n' +
      '21/12/2026,SO-20261221-21,,B SDN BHD,Choc,ML121101,10,10,0,,TRUE,0\n' +
      ',,,,,,,,0,DONE,,\n'
  );
  assert.deepEqual(orders.map((o) => [o.salesOrderNo, o.poNumber, o.customerName, o.lines.length, o.looksDone]), [
    ['SO-20261217-20', 'PO-1 & PO-2', 'A SDN BHD', 2, false],
    ['SO-20261221-21', '', 'B SDN BHD', 1, true]
  ]);
  assert.equal(orders[0].lines[0].ctn, 40);
  assert.equal(orders[0].lines[0].remark, '1x');
  assert.equal(notes.length, 1);
});

test('an unreadable quantity is kept as a line that needs an answer, never dropped', () => {
  const { orders, notes } = parseOrders('Item Desc,UOM,QTY\nSauce,BTL,TBC\n,,99\n');
  assert.equal(orders[0].lines.length, 1);
  assert.match(cartons('TBC', 'BTL', '', 6).problem, /not a number/);
  assert.match(notes[0], /Row 3/);
});

test('CSV details: quotes, apostrophes, semicolons, pasted cells and the Windows alphabet', () => {
  assert.deepEqual(parseCells(`"A, ""B""",SMITH'S\r\nx,y`), [['A, "B"', "SMITH'S"], ['x', 'y']]);
  assert.deepEqual(parseCells('a;b\n1;2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCells('a\tb, c'), [['a', 'b, c']]);
  assert.equal(decodeCsv(new Uint8Array([0x43, 0x72, 0xe8, 0x6d, 0x65]).buffer), 'Crème');
  assert.equal(decodeCsv(new TextEncoder().encode('Crème').buffer as ArrayBuffer), 'Crème');
  assert.deepEqual(parseOrders('').orders, []);
});

test('products are found by code or by name, with the right pack size', () => {
  assert.equal(match('CATCHER CREME CHOCOLATE POWDER 1KG').sku, 'ML121101');
  assert.equal(match('CATCHER GOURMET CARAMEL SAUCE - 2L').sku, 'ML221102');
  assert.equal(match('CATCHER GOURMET CARAMEL SAUCE 500ML').sku, 'ML241102');
  assert.equal(match('CATCHER CARAMEL FLAVOURED SYRUP - 750ML').sku, 'ML261102');
  assert.equal(match('CATCHER CARAMEL FLAVOURED SYRUP 300ML').sku, 'ML281102');
  assert.equal(match('anything', 'ml221102').sku, 'ML221102');
});

test('an unclear product is never filled in, only offered', () => {
  const near = match('CATCHER YOGURT MIX 1KG');
  assert.equal(near.sku, '');
  assert.equal(near.choices[0], 'ML121109');
  assert.equal(match('CATCHER GOURMET CARAMEL SAUCE 1L').sku, '', 'another size is another product');
  assert.deepEqual(match('SOMETHING ELSE', 'XX1').sku, '');

  // Old and new recipe: always ask, also when the customer gives the old code. Our own sheet is exact.
  for (const m of [match('CATCHER STRAWBERRY FRUITY SAUCE - 1 LITER'), match('CATCHER STRAWBERRY FRUITY SAUCE - 1 LITER', 'ML251101')]) {
    assert.equal(m.sku, '');
    assert.deepEqual(m.choices, ['ML251101', 'ML251101-1']);
  }
  assert.equal(match('whatever', 'ML251101', true).sku, 'ML251101');

  const clash = match('CATCHER GOURMET CARAMEL SAUCE 500ML', 'ML221102');
  assert.equal(clash.sku, '');
  assert.deepEqual(clash.choices, ['ML221102', 'ML241102']);
});

test('bottles become cartons only when the numbers fit exactly', () => {
  assert.equal(cartons('150', 'BTL', '', 3).cartons, 50);
  assert.equal(cartons('300', 'BAG', '50', 6).cartons, 50);
  assert.equal(cartons('40', 'CTN', '', 6).cartons, 40);
  assert.equal(cartons('', '', '40', 6).cartons, 40);

  const wrong = cartons('60', 'BTL', '10', 3);
  assert.equal(wrong.cartons, undefined);
  assert.deepEqual(wrong.choices, [20, 10]);

  assert.equal(cartons('26', 'BTL', '4', 6).cartons, undefined);
  assert.equal(cartons('26', 'BTL', '', 6).cartons, undefined);
  assert.equal(cartons('2.5', 'CTN').cartons, undefined);
  assert.equal(cartons('-6', 'BTL', '', 6).cartons, undefined);
  assert.equal(cartons('6', '', '', 6).cartons, undefined, 'no unit: could be bottles or cartons');
  assert.equal(cartons('6', 'PALLET', '', 6).cartons, undefined);

  // Units per carton not set yet
  assert.equal(cartons('60', 'BTL').cartons, undefined);
  const unchecked = cartons('60', 'BTL', '10');
  assert.equal(unchecked.cartons, 10);
  assert.match(unchecked.note, /Not checked/);
});

test('customer, orders already entered, and the next sales order number', () => {
  const customers = [{ companyName: 'SWIFT (M) SDN. BHD.' }, { companyName: 'OTHER' }];
  assert.equal(matchCustomer('Swift (M) Sdn Bhd', customers), customers[0]);
  assert.equal(matchCustomer('', customers), undefined);

  const orders = [
    { salesOrderNo: 'SO-20261217-20', poNumber: 'PO-1 & PO 2', status: 'PENDING' as const },
    { salesOrderNo: 'SO-20261221-21', poNumber: 'PO-3', status: 'CANCELLED' as const },
    { salesOrderNo: 'SO-2026-8123', poNumber: '', status: 'PENDING' as const }
  ];
  assert.equal(findExisting({ salesOrderNo: '', poNumber: 'PO2' }, orders).samePo, orders[0]);
  assert.equal(findExisting({ salesOrderNo: '', poNumber: 'PO-3' }, orders).samePo, undefined);
  assert.equal(findExisting({ salesOrderNo: 'so-20261221-21', poNumber: '' }, orders).sameSo, orders[1]);
  assert.deepEqual(findExisting({ salesOrderNo: '', poNumber: '' }, orders), { sameSo: undefined, samePo: undefined });
  assert.equal(nextSalesOrderNo(orders, new Date(2026, 11, 29)), 'SO-20261229-22');
  assert.equal(nextSalesOrderNo(orders, new Date(2027, 0, 4)), 'SO-20270104-01');
});

test('pack size import: reads the ProductCode sheet and never guesses', () => {
  assert.equal(readPackSize('1 KG x 6 PKT/CTN'), 6);
  assert.equal(readPackSize('1.5 LITER x 6 BTL/CTN'), 6);
  assert.equal(readPackSize('500 ML x 15 BTL/CTN'), 15);
  assert.equal(readPackSize('100PCS/CTN'), 100);
  for (const bad of ['', '12 x 500ML/CTN', '1.5 BTL/CTN', '0', 'abc', '500 ML']) assert.equal(readPackSize(bad), undefined, bad);

  const item = (sku: string, unitsPerCarton?: number, unit = 'Carton') => ({ sku, name: sku, unit, unitsPerCarton });
  const file = parsePackSizes(
    'PRODUCT DESCRIPTION,Product Code,HS Code,Shel Life,Pack Size\n' +
      'a,NEW1,,,1 KG x 6 PKT/CTN\nb,SAME,,,2 LITERS x 3 BTL/CTN\nc,DIFF,,,2 LITERS x 3 BTL/CTN\nd,PUMP,,,100PCS/CTN\n' +
      'e,EMPTY,,,\nf,ODD,,,one box\ng,GONE,,,1 KG x 6 PKT/CTN\nh,TWICE,,,1 KG x 6 PKT/CTN\nh,TWICE,,,1 KG x 5 PKT/CTN\n',
    [item('new1'), item('SAME', 3), item('DIFF', 6), item('PUMP', undefined, 'Pcs'), item('EMPTY'), item('ODD'), item('TWICE'), item('MISSING')]
  );
  assert.deepEqual(file.rows.map((r) => [r.sku, r.units, r.status]), [['new1', 6, 'NEW'], ['DIFF', 3, 'CHANGE'], ['PUMP', 100, 'PIECES']]);
  assert.equal(file.same, 1);
  assert.deepEqual(file.noSize, ['EMPTY']);
  assert.deepEqual(file.unreadable.map((t) => t.split(':')[0]), ['ODD', 'TWICE']);
  assert.deepEqual(file.notInCatalog, ['GONE']);
  assert.deepEqual(file.notInFile, ['MISSING']);
  assert.equal(parsePackSizes('no headings here', []).hasHeadings, false);
});
