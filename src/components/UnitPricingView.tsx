import React, { useMemo, useState } from 'react';
import { DollarSign, Search, Save, RotateCcw, CheckCircle2, AlertCircle, Lock, Undo2 } from 'lucide-react';
import { ProductSKU, AuditCategory } from '../types/wms';
import { UserProfile } from '../types/roles';
import { updateSkuPrices } from '../services/api';

interface UnitPricingViewProps {
  skus: ProductSKU[];
  currentUser: UserProfile;
  onRefresh: () => void;
  onLogAuditActivity?: (
    actionCategory: AuditCategory,
    actionType: string,
    targetEntity: string,
    details: string,
    severity?: 'INFO' | 'WARNING' | 'CRITICAL'
  ) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

// Accepts "12", "12.5", "12.50" (max 2 decimals, not negative).
const PRICE_PATTERN = /^\d+(\.\d{0,2})?$/;

const fmt = (v: number | undefined) => (typeof v === 'number' ? v.toFixed(2) : '');

export const UnitPricingView: React.FC<UnitPricingViewProps> = ({ skus, currentUser, onRefresh, onDirtyChange }) => {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('ALL');
  const [onlyUnpriced, setOnlyUnpriced] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const isAdmin = currentUser.role === 'Admin';

  const categories = useMemo(
    () => Array.from(new Set<string>(skus.map((s) => s.category).filter(Boolean))).sort((a, b) => a.localeCompare(b)),
    [skus]
  );

  const visibleSkus = useMemo(() => {
    const q = search.trim().toLowerCase();
    return skus
      .filter((s) => category === 'ALL' || s.category === category)
      .filter((s) => !onlyUnpriced || typeof s.unitCost !== 'number')
      .filter(
        (s) =>
          !q ||
          s.sku.toLowerCase().includes(q) ||
          (s.name || '').toLowerCase().includes(q) ||
          (s.barcode || '').toLowerCase().includes(q)
      )
      .sort((a, b) => a.sku.localeCompare(b.sku));
  }, [skus, search, category, onlyUnpriced]);

  // Work out which drafts are real changes and which are invalid.
  const { changes, invalid } = useMemo(() => {
    const changes: Array<{ sku: string; unitCost: number }> = [];
    const invalid = new Set<string>();
    for (const [code, text] of Object.entries(drafts) as Array<[string, string]>) {
      const sku = skus.find((s) => s.sku === code);
      if (!sku) continue;
      const t = text.trim();
      if (!PRICE_PATTERN.test(t)) {
        invalid.add(code);
        continue;
      }
      const value = Math.round(Number(t) * 100) / 100;
      if (value !== sku.unitCost) changes.push({ sku: code, unitCost: value });
    }
    return { changes, invalid };
  }, [drafts, skus]);

  const dirty = changes.length > 0 || invalid.size > 0;
  React.useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const pricedCount = skus.filter((s) => typeof s.unitCost === 'number').length;

  const setDraft = (code: string, text: string) => {
    setMessage(null);
    setDrafts((d) => ({ ...d, [code]: text }));
  };

  const resetRow = (code: string) => {
    setDrafts((d) => {
      const next = { ...d };
      delete next[code];
      return next;
    });
  };

  const discardAll = () => {
    setDrafts({});
    setMessage(null);
  };

  const handleSave = async () => {
    if (!isAdmin || saving) return;
    if (invalid.size > 0) {
      setMessage({ kind: 'error', text: `Fix ${invalid.size} invalid price${invalid.size > 1 ? 's' : ''} before saving (numbers only, up to 2 decimals).` });
      return;
    }
    if (changes.length === 0) return;
    setSaving(true);
    setMessage(null);
    try {
      const result = await updateSkuPrices(changes);
      setDrafts({});
      setMessage({ kind: 'ok', text: `Saved new unit price for ${result.updatedCount} SKU${result.updatedCount === 1 ? '' : 's'}.` });
      onRefresh();
    } catch (err: any) {
      setMessage({ kind: 'error', text: err?.message || 'Failed to save unit prices.' });
    } finally {
      setSaving(false);
    }
  };

  // Enter moves to the next price box, so prices can be typed down the list quickly.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, index: number) => {
    if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const nextIndex = e.key === 'ArrowUp' ? index - 1 : index + 1;
      const next = document.querySelector<HTMLInputElement>(`input[data-price-row="${nextIndex}"]`);
      if (next) {
        next.focus();
        next.select();
      }
    } else if (e.key === 'Escape') {
      resetRow(visibleSkus[index].sku);
    }
  };

  if (!isAdmin) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center shadow-xs">
        <Lock className="w-8 h-8 text-slate-400 mx-auto mb-3" />
        <p className="font-bold text-slate-800">Unit pricing is only available to Admin users.</p>
      </div>
    );
  }

  return (
    <div className="bg-white border border-slate-200 rounded-2xl shadow-xs overflow-hidden">
      {/* Header */}
      <div className="p-4 md:p-5 border-b border-slate-200 bg-slate-50/60 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
            <DollarSign className="w-5 h-5 text-cyan-600" />
            <span>Unit Pricing</span>
            <span className="text-[10px] bg-rose-100 text-rose-700 border border-rose-200 px-1.5 py-0.5 rounded font-bold uppercase tracking-wide">
              Admin only
            </span>
          </h3>
          <p className="text-xs text-slate-500 mt-1">
            Edit the unit price of each SKU. Lots already in stock keep the cost they were received at. Every change is recorded in the audit log.
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs shrink-0">
          <div className="px-3 py-2 rounded-xl bg-white border border-slate-200">
            <span className="text-slate-500">SKUs </span>
            <span className="font-bold text-slate-900">{skus.length}</span>
          </div>
          <div className="px-3 py-2 rounded-xl bg-white border border-slate-200">
            <span className="text-slate-500">Priced </span>
            <span className="font-bold text-emerald-700">{pricedCount}</span>
          </div>
          <div className="px-3 py-2 rounded-xl bg-white border border-slate-200">
            <span className="text-slate-500">No price </span>
            <span className="font-bold text-amber-700">{skus.length - pricedCount}</span>
          </div>
        </div>
      </div>

      {/* Toolbar */}
      <div className="p-4 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 flex-1">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search SKU code, name or barcode..."
              className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-500/40 focus:border-cyan-500"
            />
          </div>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="px-3 py-2 text-xs border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-cyan-500/40"
          >
            <option value="ALL">All categories</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-xs text-slate-700 font-medium cursor-pointer select-none">
            <input type="checkbox" checked={onlyUnpriced} onChange={(e) => setOnlyUnpriced(e.target.checked)} className="accent-cyan-600" />
            Only SKUs without a price
          </label>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {invalid.size > 0 && (
            <span className="text-[11px] font-semibold text-rose-700">
              {invalid.size} invalid price{invalid.size > 1 ? 's' : ''} (numbers only, max 2 decimals)
            </span>
          )}
          <button
            onClick={discardAll}
            disabled={!dirty || saving}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold rounded-xl border border-slate-300 text-slate-700 bg-white hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            <RotateCcw className="w-4 h-4" />
            Discard
          </button>
          <button
            onClick={handleSave}
            disabled={changes.length === 0 || invalid.size > 0 || saving}
            className="flex items-center gap-1.5 px-4 py-2 text-xs font-extrabold rounded-xl text-white bg-cyan-600 hover:bg-cyan-700 shadow-sm disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            <Save className="w-4 h-4" />
            {saving ? 'Saving...' : `Save changes${changes.length ? ` (${changes.length})` : ''}`}
          </button>
        </div>
      </div>

      {message && (
        <div
          className={`mx-4 mt-4 px-4 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-2 border ${
            message.kind === 'ok' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-rose-50 text-rose-800 border-rose-200'
          }`}
        >
          {message.kind === 'ok' ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
          {message.text}
        </div>
      )}

      {/* Table */}
      <div className="overflow-x-auto p-4">
        <table className="w-full text-left text-xs border border-slate-200 rounded-xl overflow-hidden">
          <thead className="bg-slate-100 text-slate-600 uppercase tracking-wider text-[10px]">
            <tr>
              <th className="px-3 py-2.5 font-bold">SKU</th>
              <th className="px-3 py-2.5 font-bold">Item Name</th>
              <th className="px-3 py-2.5 font-bold">Category</th>
              <th className="px-3 py-2.5 font-bold">Unit</th>
              <th className="px-3 py-2.5 font-bold text-right">Current Unit Price ($)</th>
              <th className="px-3 py-2.5 font-bold text-right w-44">New Unit Price ($)</th>
              <th className="px-3 py-2.5 font-bold w-10"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {visibleSkus.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-10 text-center text-slate-500">
                  No SKUs match your search.
                </td>
              </tr>
            )}
            {visibleSkus.map((s, i) => {
              const hasDraft = drafts[s.sku] !== undefined;
              const value = hasDraft ? drafts[s.sku] : fmt(s.unitCost);
              const isInvalid = invalid.has(s.sku);
              const isChanged = changes.some((c) => c.sku === s.sku);
              return (
                <tr
                  key={s.sku}
                  className={isInvalid ? 'bg-rose-50/70' : isChanged ? 'bg-cyan-50/70' : 'hover:bg-slate-50'}
                >
                  <td className="px-3 py-2 font-mono font-bold text-slate-900 whitespace-nowrap">{s.sku}</td>
                  <td className="px-3 py-2 text-slate-800">{s.name}</td>
                  <td className="px-3 py-2 text-slate-600">{s.category}</td>
                  <td className="px-3 py-2 text-slate-600">{s.unit}</td>
                  <td className="px-3 py-2 text-right font-mono text-slate-700">
                    {typeof s.unitCost === 'number' ? (
                      s.unitCost.toFixed(2)
                    ) : (
                      <span className="text-amber-700 font-sans font-semibold">Not set</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <input
                      type="text"
                      inputMode="decimal"
                      data-price-row={i}
                      value={value}
                      placeholder="0.00"
                      onChange={(e) => setDraft(s.sku, e.target.value)}
                      onKeyDown={(e) => handleKeyDown(e, i)}
                      onFocus={(e) => e.target.select()}
                      className={`w-32 px-2.5 py-1.5 text-right font-mono text-xs rounded-lg border focus:outline-none focus:ring-2 ${
                        isInvalid
                          ? 'border-rose-400 focus:ring-rose-400/40'
                          : isChanged
                          ? 'border-cyan-500 focus:ring-cyan-500/40 font-bold text-cyan-800'
                          : 'border-slate-300 focus:ring-cyan-500/40'
                      }`}
                      title={isInvalid ? 'Enter a number with up to 2 decimals, e.g. 12.50' : 'Enter / ↓ next row, ↑ previous row, Esc undo'}
                    />
                  </td>
                  <td className="px-2 py-2 text-center">
                    {hasDraft && (
                      <button
                        onClick={() => resetRow(s.sku)}
                        className="p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                        title="Undo this row"
                      >
                        <Undo2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="text-[11px] text-slate-500 mt-2">
          Showing {visibleSkus.length} of {skus.length} SKUs. Tip: press Enter to jump to the next row, Esc to undo a row.
        </p>
      </div>
    </div>
  );
};
