// Reads a sales order from CSV text (or cells pasted from Excel) for the Import Order window
// (src/components/OrderImportModal.tsx). Nothing here saves anything.
//
// Two layouts are understood, by their column headings:
//   1. a customer's purchase order:  Item Code (optional) | Item Desc | UOM | QTY | CTN (optional)
//      with the customer and PO number in the rows above. One file may hold several POs.
//   2. our own Sales Order sheet:    Date | Sales Order NO. | PO Number | CUSTOMER | PRODUCT DESCRIPTION |
//      PRODUCT CODE | Order QTY (CTN) | ... where an empty cell means "same as the row above".
import { PickOrder, ProductSKU } from '../types/wms';

export interface ImportLine {
  row: number; // row number in the file
  code: string;
  description: string;
  uom: string;
  qtyText: string; // as written in the file
  ctnText: string;
  qty?: number; // undefined = empty or not a number
  ctn?: number;
  remark: string;
  poNumber: string;
}

export interface ImportOrder {
  layout: 'CUSTOMER_PO' | 'SALES_ORDER_SHEET';
  salesOrderNo: string;
  poNumber: string;
  customerName: string;
  orderDate: string;
  remark: string;
  /** Our own sheet shows every line as allocated (OUTSTANDING 0): this order was probably handled already. */
  looksDone: boolean;
  lines: ImportLine[];
}

type SkuInfo = Pick<ProductSKU, 'sku' | 'name' | 'unitsPerCarton'>;

// ------------------------------------------------------------------ reading the file

/** Excel's plain "CSV" is saved in the Windows alphabet, "CSV UTF-8" in UTF-8. Reads both (è, é, ...). */
export function decodeCsv(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Splits CSV text into cells. Finds out itself whether commas, semicolons or tabs (pasted cells) are used. */
export function parseCells(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const count = (ch: string) => text.split(ch).length - 1;
  const sep = count('\t') > 0 ? '\t' : count(';') > count(',') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const endCell = () => {
    row.push(cell.replace(/\s+/g, ' ').trim());
    cell = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (ch === '"' && cell.trim() === '') {
      cell = '';
      quoted = true;
    } else if (ch === sep) endCell();
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endCell();
      rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell || row.length) {
    endCell();
    rows.push(row);
  }
  return rows;
}

/** "1,200" -> 1200. Empty or not a number -> undefined. */
export function toNumber(text: string): number | undefined {
  const t = text.replace(/\s/g, '');
  if (!/^-?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(t)) return undefined;
  return Number(t.replace(/,/g, ''));
}

const HEADINGS = {
  code: ['itemcode', 'productcode', 'sku', 'skucode', 'code'],
  description: ['itemdesc', 'itemdescription', 'productdescription', 'description', 'itemname', 'productname'],
  uom: ['uom', 'unit', 'unitofmeasure'],
  qty: ['qty', 'quantity', 'orderqty'],
  ctn: ['ctn', 'ctns', 'carton', 'cartons', 'qtyctn', 'orderqtyctn'],
  so: ['salesorderno', 'sono', 'salesorder'],
  po: ['ponumber', 'pono', 'customerpo'],
  customer: ['customer', 'customername'],
  date: ['date', 'orderdate'],
  remark: ['remark', 'remarks'],
  outstanding: ['outstanding']
};
type Columns = Partial<Record<keyof typeof HEADINGS, number>>;

function readHeadings(cells: string[]): Columns | null {
  const found: Columns = {};
  cells.forEach((cell, i) => {
    const key = cell.toLowerCase().replace(/[^a-z]/g, '');
    for (const name of Object.keys(HEADINGS) as Array<keyof typeof HEADINGS>) {
      if (found[name] === undefined && HEADINGS[name].includes(key)) found[name] = i;
    }
  });
  const hasProduct = found.description !== undefined || found.code !== undefined;
  return hasProduct && (found.qty !== undefined || found.ctn !== undefined) ? found : null;
}

const PO_NUMBER = /^P\.?O\.?(?![A-Z])[\s\-:#.]*(?=[A-Z0-9\-/ ]*\d)[A-Z0-9][A-Z0-9\-/ ]*$/i;

export function parseOrders(text: string): { orders: ImportOrder[]; notes: string[] } {
  const orders: ImportOrder[] = [];
  const notes: string[] = [];
  let cols: Columns | null = null;
  let current: ImportOrder | null = null;
  let above: string[] = []; // text rows since the last product row: the title of the next PO

  const newOrder = (o: Partial<ImportOrder>): ImportOrder => {
    const order: ImportOrder = {
      layout: 'CUSTOMER_PO', salesOrderNo: '', poNumber: '', customerName: '', orderDate: '', remark: '', looksDone: false, lines: [], ...o
    };
    orders.push(order);
    return order;
  };

  const outstanding = new Map<ImportOrder, string[]>();
  let zeroRows = 0;
  let lastPo = ''; // our own sheet: the PO of the row above

  parseCells(text).forEach((cells, index) => {
    const headings = readHeadings(cells);
    if (headings) {
      cols = headings;
      if (cols.so === undefined && cols.customer === undefined) {
        const title = above.filter((t) => !t.startsWith('*') && !/^(remark|e-?mail|by|order date|date)\b/i.test(t));
        const po = title.filter((t) => PO_NUMBER.test(t)).pop() || '';
        const names = title.filter((t) => t !== po && !/^P\.?O\b/i.test(t));
        const company = names.filter((t) => /\b(SDN|BHD|LTD|INC|LLC|CORP|ENTERPRISE|TRADING)\b/i.test(t)).pop() || names.pop() || '';
        current = newOrder({ poNumber: po, customerName: company });
      } else current = null;
      above = [];
      return;
    }

    const filled = cells.filter(Boolean);
    if (filled.length === 0) return;
    const get = (name: keyof Columns) => (cols && cols[name] !== undefined ? cells[cols[name]!] || '' : '');
    const code = get('code');
    const description = get('description');
    const qtyText = get('qty');
    const ctnText = get('ctn');
    const isEmptyQty = (t: string) => t === '' || t === '-' || toNumber(t) === 0;

    // Our own sheet: the order details can stand on a row with quantity 0, so read them first.
    const ownSheet = !!cols && (cols.so !== undefined || cols.customer !== undefined);
    if (ownSheet && (code || description)) {
      const so = get('so');
      const po = get('po');
      const customer = get('customer');
      const isNew =
        !current ||
        (so !== '' && so !== current.salesOrderNo) ||
        (customer !== '' && current.customerName !== '' && customer !== current.customerName) ||
        // One sales order may cover several POs; without a sales order number the PO tells orders apart.
        (current.salesOrderNo === '' && po !== '' && lastPo !== '' && po !== lastPo);
      if (isNew) {
        current = newOrder({ layout: 'SALES_ORDER_SHEET', salesOrderNo: so, customerName: customer, orderDate: get('date') });
        lastPo = '';
      }
      lastPo = po || lastPo;
      if (!current!.customerName) current!.customerName = customer;
    }

    if (!cols || (isEmptyQty(qtyText) && isEmptyQty(ctnText))) {
      if (ownSheet) {
        if (code || description) zeroRows++;
        return;
      }
      // Not an order line: a title, a note, or a product that was not ordered.
      const uom = get('uom');
      if (filled.length === 1 || !cols || (!uom && !code)) above.push(filled[0]);
      const note = filled[0].match(/^(?:\*+|remarks?\s*:)\s*(.+)$/i);
      if (note && current) current.remark = [current.remark, note[1]].filter(Boolean).join(' | ');
      return;
    }

    if (!code && !description) {
      notes.push(`Row ${index + 1} has a quantity but no product, so it was left out (a total?).`);
      return;
    }
    above = [];

    const order = current!;
    const own = order.layout === 'SALES_ORDER_SHEET';
    order.lines.push({
      row: index + 1,
      code,
      description,
      uom: get('uom'),
      qtyText,
      ctnText,
      qty: isEmptyQty(qtyText) ? undefined : toNumber(qtyText),
      ctn: isEmptyQty(ctnText) ? undefined : toNumber(ctnText),
      remark: get('remark') === '0' ? '' : get('remark'),
      poNumber: own ? lastPo : order.poNumber
    });
    if (own && cols.outstanding !== undefined) outstanding.set(order, [...(outstanding.get(order) || []), get('outstanding')]);
  });

  if (zeroRows) notes.push(`${zeroRows} row(s) with quantity 0 were left out.`);

  const withLines = orders.filter((o) => o.lines.length > 0);
  for (const o of withLines) {
    if (o.layout !== 'SALES_ORDER_SHEET') continue;
    o.poNumber = [...new Set(o.lines.map((l) => l.poNumber).filter(Boolean))].join(' & ');
    const left = outstanding.get(o);
    o.looksDone = !!left && left.every((t) => t !== '' && (toNumber(t) ?? 1) <= 0);
  }
  return { orders: withLines, notes };
}

// ------------------------------------------------------------------ finding the product

// Words that customers add or leave out without meaning another product.
const FILLER = new Set(['CATCHER', 'CATHER', 'GOURMET', 'FLAVOURED', 'FLAVORED', 'FAVOURED', 'FLAVOUR', 'POWDER']);

/** The words that matter, plus the pack size in ml or g: "CATCHER PEACH FRUITY SAUCE - 1 LITER" -> FRUITY PEACH SAUCE, 1000. */
function nameKey(name: string): { words: string; base: string; size?: number } {
  let text = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  let size: number | undefined;
  text = text.replace(/(\d+(?:\.\d+)?)\s*(ML|LITERS?|LITRES?|LTRS?|L|KGS?|GM?)\b/, (_m, n, unit) => {
    size = Math.round(Number(n) * (/^(L|KG)/.test(unit) ? 1000 : 1));
    return ' ';
  });
  const list = text.split(/[^A-Z0-9.]+/).filter((w) => w && !FILLER.has(w));
  // The catalog leaves out the usual size of these products.
  if (size === undefined) {
    if (list.includes('SYRUP')) size = 750;
    else if (list.includes('FRUITY') || !list.some((w) => w === 'SAUCE' || w === 'PUMP')) size = 1000;
  }
  const key = (ws: string[]) => [...new Set(ws)].sort().join(' ');
  return { words: key(list), base: key(list.filter((w) => w !== 'NEW' && w !== 'RECIPE')), size };
}

/** 0..1, how much two texts look alike (shared letter pairs). */
function likeness(a: string, b: string): number {
  const pairs = (s: string) => {
    const out: string[] = [];
    for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
    return out;
  };
  const left = pairs(a);
  const right = pairs(b);
  if (!left.length || !right.length) return a === b ? 1 : 0;
  const total = left.length + right.length;
  let same = 0;
  for (const p of left) {
    const at = right.indexOf(p);
    if (at >= 0) {
      same++;
      right.splice(at, 1);
    }
  }
  return (2 * same) / total;
}

export interface SkuMatch {
  sku: string; // '' = the user must choose
  choices: string[]; // likely products to offer, best first
  reason: string; // why the user must choose
}

/**
 * Finds the product for one line. Only a clear match is filled in; everything else is left to the user.
 * A product with an old and a "(New Recipe)" version is always asked, even when the customer wrote a code:
 * customers keep using the old code for the new recipe.
 */
export function matchSku(line: Pick<ImportLine, 'code' | 'description'>, skus: SkuInfo[], ownSheet: boolean): SkuMatch {
  const code = line.code.trim().toUpperCase();
  const byCode = code ? skus.find((s) => s.sku.toUpperCase() === code) : undefined;
  if (byCode && ownSheet) return { sku: byCode.sku, choices: [], reason: '' };

  const keys = skus.map((s) => ({ sku: s.sku, ...nameKey(s.name) }));
  const wanted = nameKey(line.description);
  const sameName = line.description ? keys.filter((k) => k.base === wanted.base && k.size === wanted.size) : [];

  if (byCode) {
    const own = keys.find((k) => k.sku === byCode.sku)!;
    const versions = keys.filter((k) => k.base === own.base && k.size === own.size);
    if (versions.length > 1) {
      return { sku: '', choices: versions.map((k) => k.sku), reason: 'More than one version of this product exists. Choose the right one.' };
    }
    if (sameName.length > 0 && !sameName.some((k) => k.sku === byCode.sku)) {
      return {
        sku: '', choices: [byCode.sku, ...sameName.map((k) => k.sku)], reason: 'The code and the description in the file are different products. Choose the right one.'
      };
    }
    return { sku: byCode.sku, choices: [], reason: '' };
  }

  if (sameName.length === 1 && sameName[0].words === wanted.words) return { sku: sameName[0].sku, choices: [], reason: '' };
  if (sameName.length > 1) {
    return { sku: '', choices: sameName.map((k) => k.sku), reason: 'More than one version of this product exists. Choose the right one.' };
  }
  const choices = keys
    .map((k) => ({ sku: k.sku, score: likeness(wanted.base, k.base) - (k.size === wanted.size ? 0 : 0.3) }))
    .filter((k) => k.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((k) => k.sku);
  return { sku: '', choices, reason: choices.length ? 'Not found under this name. Is it one of these?' : 'Not found. Search for the product.' };
}

// ------------------------------------------------------------------ bottles -> cartons

const CARTON_UNITS = /^(CTNS?|CARTONS?)\.?$/i;
const LOOSE_UNITS = /^(BTLS?|BOTTLES?|PKTS?|PACKETS?|PACKS?|BAGS?|POUCH(ES)?|PCS?|PIECES?|UNITS?|EA|NOS?)\.?$/i;

export interface CartonResult {
  cartons?: number; // undefined = the user must enter or choose it
  choices: number[]; // possible answers to offer
  problem: string; // why the user must decide
  note: string; // information only
}

/** Works out the cartons of one line. Never rounds: anything that does not fit exactly is left to the user. */
export function toCartons(line: Pick<ImportLine, 'uom' | 'qty' | 'ctn' | 'qtyText' | 'ctnText'>, unitsPerCarton?: number): CartonResult {
  const ask = (problem: string, choices: Array<number | undefined> = []): CartonResult => ({
    problem,
    choices: [...new Set(choices.filter((n): n is number => n !== undefined && Number.isInteger(n) && n > 0))],
    note: ''
  });
  const fine = (cartons: number, note = ''): CartonResult => ({ cartons, choices: [], problem: '', note });
  const { qty, ctn, uom } = line;

  for (const [text, value] of [[line.qtyText, qty], [line.ctnText, ctn]] as const) {
    const n = toNumber(text);
    if (value === undefined && text !== '' && text !== '-' && n === undefined) return ask(`"${text}" is not a number.`);
    if (n !== undefined && n < 0) return ask('The quantity is below 0.');
  }

  if (qty === undefined || CARTON_UNITS.test(uom)) {
    const cartons = ctn ?? qty;
    if (cartons === undefined) return ask('No quantity in the file.');
    if (ctn !== undefined && qty !== undefined && ctn !== qty) return ask(`The file says both ${qty} and ${ctn} cartons.`, [qty, ctn]);
    return Number.isInteger(cartons) ? fine(cartons) : ask(`${cartons} is not a whole number of cartons.`);
  }

  if (!LOOSE_UNITS.test(uom)) {
    return ask(uom ? `Unknown unit "${uom}".` : 'The file does not say if this is bottles or cartons.', [ctn]);
  }
  if (!unitsPerCarton) {
    if (ctn === undefined) return ask('Units per carton is not set for this product.');
    return Number.isInteger(ctn) && Number.isInteger(qty / ctn)
      ? fine(ctn, 'Cartons taken from the file. Not checked: units per carton is not set for this product.')
      : ask(`${qty} ${uom} does not divide evenly over ${ctn} cartons.`);
  }
  const cartons = qty / unitsPerCarton;
  if (!Number.isInteger(cartons)) return ask(`${qty} ${uom} is not full cartons (${unitsPerCarton} per carton).`);
  if (ctn !== undefined && ctn !== cartons) {
    return ask(`${qty} ${uom} at ${unitsPerCarton} per carton is ${cartons} CTN, but the file says ${ctn} CTN.`, [cartons, ctn]);
  }
  return fine(cartons);
}

// ------------------------------------------------------------------ order details

const plain = (text: string | undefined) => (text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** The customer in the directory with this name; full stops, brackets and spaces do not matter. */
export function matchCustomer<T extends { companyName: string }>(name: string, customers: T[]): T | undefined {
  const wanted = plain(name);
  const found = wanted ? customers.filter((c) => plain(c.companyName) === wanted) : [];
  return found.length === 1 ? found[0] : undefined;
}

type OrderRef = Pick<PickOrder, 'salesOrderNo' | 'poNumber' | 'status'>;

/** Orders already in ApexWMS with this sales order number, or that cover one of these POs ("PO-1 & PO-2"). */
export function findExisting<T extends OrderRef>(order: Pick<ImportOrder, 'salesOrderNo' | 'poNumber'>, orders: T[]): { sameSo?: T; samePo?: T } {
  const parts = (po: string | undefined) => (po || '').split('&').map(plain).filter(Boolean);
  const so = plain(order.salesOrderNo);
  const pos = parts(order.poNumber);
  const active = orders.filter((o) => o.status !== 'CANCELLED');
  return {
    sameSo: so ? orders.find((o) => plain(o.salesOrderNo) === so) : undefined,
    samePo: active.find((o) => parts(o.poNumber).some((p) => pos.includes(p)))
  };
}

/** Next number in the style of the Sales Order sheet: SO-YYYYMMDD-NN, where NN counts up within the month. */
export function nextSalesOrderNo(orders: OrderRef[], today: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const month = `${today.getFullYear()}${two(today.getMonth() + 1)}`;
  const used = orders.map((o) => (o.salesOrderNo || '').match(/^SO-(\d{6})\d{2}-(\d+)$/)).filter((m) => m && m[1] === month);
  const last = Math.max(0, ...used.map((m) => Number(m![2])));
  return `SO-${month}${two(today.getDate())}-${two(last + 1)}`;
}
