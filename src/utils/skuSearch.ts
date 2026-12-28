// Search rules behind the product search box (src/components/SkuSearchBox.tsx).
import { ProductSKU } from '../types/wms';

type Searchable = Pick<ProductSKU, 'sku' | 'name' | 'barcode'>;

const norm = (text: string | undefined) => (text || '').trim().toLowerCase();
const only = <T,>(found: T[]): T | undefined => (found.length === 1 ? found[0] : undefined);

export const skuLabel = (s: Pick<ProductSKU, 'sku' | 'name'>) => `${s.sku} - ${s.name}`;

/** The one product this text names in full (SKU code, label, barcode or name). Undefined if none, or if several fit. */
export function findExactSku<T extends Searchable>(skus: T[], text: string): T | undefined {
  const q = norm(text);
  if (!q) return undefined;
  return (
    skus.find((s) => s.sku === text.trim()) ||
    only(skus.filter((s) => norm(s.sku) === q)) ||
    only(skus.filter((s) => norm(skuLabel(s)) === q)) ||
    only(skus.filter((s) => norm(s.barcode) === q)) ||
    only(skus.filter((s) => norm(s.name) === q))
  );
}

/** Products whose code or name contains every typed word. Best matches first; an empty search returns all. */
export function searchSkus<T extends Searchable>(skus: T[], text: string): T[] {
  const q = norm(text);
  if (!q) return skus;
  const words = q.split(/\s+/);
  const exact = findExactSku(skus, text);
  const rank = (s: T) => (s === exact ? 0 : norm(s.sku).startsWith(q) ? 1 : norm(s.name).startsWith(q) ? 2 : 3);
  return skus
    .filter((s) => s === exact || words.every((w) => norm(skuLabel(s)).includes(w)))
    .sort((a, b) => rank(a) - rank(b));
}
