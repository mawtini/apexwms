// Reads units per carton from the ProductCode sheet of the Sales Order Excel (CSV or pasted cells),
// for the Import Pack Sizes window (src/components/PackSizeImportModal.tsx). Nothing here saves anything.
import { ProductSKU } from '../types/wms';
import { parseCells } from './orderImport';

/** "1 KG x 6 PKT/CTN" -> 6, "100PCS/CTN" -> 100, "6" -> 6. Anything else -> undefined; never guessed. */
export function readPackSize(text: string): number | undefined {
  const t = text.trim().toUpperCase();
  const m =
    t.match(/^(\d+)$/) ||
    t.match(/(?:^|[\sX×*])(\d+)\s*(?:BTLS?|BOTTLES?|PKTS?|PACKETS?|BAGS?|PCS?|PIECES?|UNITS?)\s*(?:\/|PER)\s*(?:CTNS?|CARTONS?)\.?$/);
  const n = m ? Number(m[1]) : 0;
  return n >= 1 && n <= 10000 ? n : undefined;
}

export type PackSizeStatus = 'NEW' | 'CHANGE' | 'PIECES';
export interface PackSizeRow {
  sku: string;
  name: string;
  packText: string;
  units: number;
  current?: number;
  status: PackSizeStatus;
}
export interface PackSizeFile {
  hasHeadings: boolean;
  rows: PackSizeRow[]; // products that can be updated
  same: number; // already have this value
  noSize: string[]; // in ApexWMS, but the file gives no pack size
  unreadable: string[]; // "CODE: text"
  notInCatalog: string[];
  notInFile: string[]; // in ApexWMS without units per carton, and not in the file
}

const letters = (t: string) => t.toLowerCase().replace(/[^a-z]/g, '');

export function parsePackSizes(text: string, skus: Array<Pick<ProductSKU, 'sku' | 'name' | 'unit' | 'unitsPerCarton'>>): PackSizeFile {
  const out: PackSizeFile = { hasHeadings: false, rows: [], same: 0, noSize: [], unreadable: [], notInCatalog: [], notInFile: [] };
  const cells = parseCells(text);
  const find = (row: string[], names: string[]) => row.findIndex((c) => names.includes(letters(c)));
  const codeNames = ['productcode', 'itemcode', 'sku', 'skucode', 'code'];
  const sizeNames = ['packsize', 'packingsize', 'packing', 'unitspercarton'];
  const head = cells.findIndex((r) => find(r, codeNames) >= 0 && find(r, sizeNames) >= 0);
  if (head < 0) return out;
  out.hasHeadings = true;
  const codeAt = find(cells[head], codeNames);
  const sizeAt = find(cells[head], sizeNames);

  // The same code twice is fine if the pack size is the same, and refused if not.
  const byCode = new Map<string, Set<string>>();
  for (const row of cells.slice(head + 1)) {
    const code = (row[codeAt] || '').toUpperCase();
    if (!code) continue;
    const sizes = byCode.get(code) || new Set<string>();
    if (row[sizeAt]) sizes.add(row[sizeAt]);
    byCode.set(code, sizes);
  }

  const catalog = new Map(skus.map((s) => [s.sku.trim().toUpperCase(), s]));
  for (const [code, sizes] of byCode) {
    const product = catalog.get(code);
    if (!product) {
      if (sizes.size) out.notInCatalog.push(code);
      continue;
    }
    if (sizes.size === 0) {
      if (!product.unitsPerCarton) out.noSize.push(product.sku);
      continue;
    }
    const packText = [...sizes].join(' / ');
    const units = [...new Set([...sizes].map(readPackSize))];
    if (units.length !== 1 || units[0] === undefined) {
      out.unreadable.push(`${product.sku}: ${packText}`);
      continue;
    }
    if (product.unitsPerCarton === units[0]) {
      out.same++;
      continue;
    }
    out.rows.push({
      sku: product.sku,
      name: product.name,
      packText,
      units: units[0],
      current: product.unitsPerCarton,
      // Stock counted in pieces: turning an order into cartons would then reserve the wrong amount.
      status: /^(pcs?|pieces?)\.?$/i.test((product.unit || '').trim()) ? 'PIECES' : product.unitsPerCarton ? 'CHANGE' : 'NEW'
    });
  }
  out.notInFile = skus.filter((s) => !s.unitsPerCarton && !byCode.has(s.sku.trim().toUpperCase())).map((s) => s.sku);
  return out;
}
