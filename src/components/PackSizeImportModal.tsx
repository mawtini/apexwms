import React, { useMemo, useState } from 'react';
import { Check, X } from 'lucide-react';
import { ProductSKU } from '../types/wms';
import { updateUnitsPerCarton } from '../services/api';
import { parsePackSizes, PackSizeRow } from '../utils/packSizeImport';
import { CsvInput } from './CsvInput';

interface PackSizeImportModalProps {
  onClose: () => void;
  onSuccess: (message: string) => void;
  skus: ProductSKU[];
}

/** Fills "units per carton" for many SKUs at once from the ProductCode sheet. Changes nothing else. */
export const PackSizeImportModal: React.FC<PackSizeImportModalProps> = ({ onClose, onSuccess, skus }) => {
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  const file = useMemo(() => parsePackSizes(text, skus), [text, skus]);
  // Only empty values are filled unless the user ticks the others.
  const isTicked = (r: PackSizeRow) => ticks[r.sku] ?? r.status === 'NEW';
  const chosen = file.rows.filter(isTicked);

  const handleSave = async () => {
    setIsSaving(true);
    setSaveError('');
    try {
      const count = await updateUnitsPerCarton(chosen.map((r) => ({ sku: r.sku, unitsPerCarton: r.units })));
      onSuccess(`✅ Units per carton saved for ${count} SKU(s).`);
    } catch (err: any) {
      setSaveError(err.message || 'Saving failed.');
      setIsSaving(false);
    }
  };

  const list = (title: string, items: string[]) =>
    items.length > 0 && (
      <details className="text-xs text-slate-600">
        <summary className="cursor-pointer font-semibold">
          {title}: {items.length}
        </summary>
        <p className="font-mono text-[11px] mt-1 pl-4">{items.join(', ')}</p>
      </details>
    );

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div role="dialog" aria-label="Import Pack Sizes" className="bg-white rounded-2xl shadow-xl border border-slate-200 w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden text-slate-900">
        <div className="p-5 border-b border-slate-200 flex items-center justify-between shrink-0">
          <div>
            <h3 className="font-bold text-lg">Import Pack Sizes</h3>
            <p className="text-xs text-slate-500">Fills "units per carton" from the ProductCode sheet. Stock, prices and names do not change.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-700 p-1 rounded-lg cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-3 overflow-y-auto">
          <CsvInput
            text={text}
            fileName={fileName}
            onLoad={(next, name) => {
              setText(next);
              setFileName(name);
              setTicks({});
              setSaveError('');
            }}
            hint="The ProductCode sheet of the Sales Order Excel"
            pasteHint="Or copy the ProductCode sheet in Excel, with its heading row, and paste it here"
          />

          {text.trim() && !file.hasHeadings && (
            <p role="alert" className="p-2.5 border rounded-lg text-xs bg-rose-50 border-rose-300 text-rose-800 font-bold">
              The file needs a heading row with "Product Code" and "Pack Size".
            </p>
          )}

          {file.hasHeadings && (
            <>
              {file.rows.length === 0 ? (
                <p className="text-xs font-semibold text-slate-700">Nothing to change.</p>
              ) : (
                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-100 text-slate-700 text-[11px] font-bold uppercase">
                      <tr>
                        <th className="p-2 w-10">Use</th>
                        <th className="p-2">Product in ApexWMS</th>
                        <th className="p-2">Pack size in the file</th>
                        <th className="p-2 text-right">Now</th>
                        <th className="p-2 text-right">New</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {[...file.rows].sort((a, b) => Number(a.status === 'NEW') - Number(b.status === 'NEW')).map((r) => (
                        <tr key={r.sku} className={r.status === 'NEW' ? '' : 'bg-amber-50'}>
                          <td className="p-2 align-top">
                            <input
                              type="checkbox"
                              aria-label={`Use ${r.sku}`}
                              checked={isTicked(r)}
                              onChange={(e) => setTicks((prev) => ({ ...prev, [r.sku]: e.target.checked }))}
                            />
                          </td>
                          <td className="p-2">
                            <span className="font-mono font-bold">{r.sku}</span> {r.name}
                            {r.status === 'CHANGE' && <p className="text-[11px] font-semibold text-amber-800">Already has another value. Tick to replace it.</p>}
                            {r.status === 'PIECES' && (
                              <p className="text-[11px] font-semibold text-amber-800">
                                Stock is counted in pieces, not cartons. Leave this out unless you change its unit first.
                              </p>
                            )}
                          </td>
                          <td className="p-2 font-mono">{r.packText}</td>
                          <td className="p-2 text-right font-mono">{r.current ?? '-'}</td>
                          <td className="p-2 text-right font-mono font-bold">{r.units}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {file.same > 0 && <p className="text-xs text-slate-600">Already correct: {file.same}</p>}
              {list('Pack size could not be read, set by hand', file.unreadable)}
              {list('No pack size in the file, set by hand', file.noSize)}
              {list('In ApexWMS without units per carton, but not in the file', file.notInFile)}
              {list('In the file but not in ApexWMS, ignored', file.notInCatalog)}
            </>
          )}
          {saveError && (
            <p role="alert" className="p-2.5 border rounded-lg text-xs bg-rose-50 border-rose-300 text-rose-800 font-bold">
              Nothing was saved. {saveError}
            </p>
          )}
        </div>

        <div className="p-4 border-t border-slate-200 flex items-center justify-end space-x-3 shrink-0">
          <button type="button" onClick={onClose} className="px-4 py-2 border border-slate-300 rounded-xl text-slate-700 text-xs font-bold hover:bg-slate-100 cursor-pointer">
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving || chosen.length === 0}
            className="px-5 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center space-x-1.5"
          >
            <Check className="w-4 h-4" />
            <span>{isSaving ? 'Saving...' : `Save ${chosen.length} pack sizes`}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
