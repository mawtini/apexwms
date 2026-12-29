import React, { useMemo, useState } from 'react';
import { AlertTriangle, Check, FileSpreadsheet, Upload, X } from 'lucide-react';
import { CustomerProfile, PickOrder, ProductSKU } from '../types/wms';
import { SkuSearchBox } from './SkuSearchBox';
import { decodeCsv, findExisting, ImportLine, matchCustomer, matchSku, parseOrders, toCartons } from '../utils/orderImport';

export interface ImportedOrder {
  salesOrderNo: string;
  poNumber: string;
  customerName: string;
  remark: string;
  items: Array<{ sku: string; qty: number; remark: string }>;
}

interface OrderImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  skus: ProductSKU[];
  customers: CustomerProfile[];
  orders: PickOrder[];
  /** Fills the New Sales Order form. Nothing is saved until the user clicks Create there. */
  onApply: (order: ImportedOrder) => void;
}

/** What the user decided for one line, on top of what the file says. */
interface LineEdit {
  sku?: string;
  cartons?: string;
  leaveOut?: boolean;
}

export const OrderImportModal: React.FC<OrderImportModalProps> = ({ isOpen, onClose, skus, customers, orders, onApply }) => {
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileError, setFileError] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [orderIndex, setOrderIndex] = useState(0);
  const [edits, setEdits] = useState<Record<string, LineEdit>>({});

  const parsed = useMemo(() => parseOrders(text), [text]);
  const order = parsed.orders[orderIndex];

  const matches = useMemo(
    () => (order ? order.lines.map((line) => matchSku(line, skus, order.layout === 'SALES_ORDER_SHEET')) : []),
    [order, skus]
  );

  if (!isOpen) return null;

  const loadText = (next: string, name: string) => {
    setText(next);
    setFileName(name);
    setFileError('');
    setOrderIndex(0);
    setEdits({});
  };

  const loadFile = async (file: File) => {
    if (!/\.(csv|txt)$/i.test(file.name)) {
      loadText('', '');
      setFileError(
        /\.xls[xmb]?$/i.test(file.name)
          ? 'This is an Excel file. In Excel, open the sheet with the order and use File > Save As > "CSV UTF-8 (Comma delimited)". Then choose that .csv file. Or copy the cells in Excel and paste them below.'
          : 'Please choose a .csv file. PDF files cannot be read yet.'
      );
      return;
    }
    loadText(decodeCsv(await file.arrayBuffer()), file.name);
  };

  const editKey = (line: ImportLine) => `${orderIndex}:${line.row}`;
  const edit = (line: ImportLine, change: LineEdit) =>
    setEdits((prev) => ({ ...prev, [editKey(line)]: { ...prev[editKey(line)], ...change } }));

  const rows = (order?.lines || []).map((line, i) => {
    const e = edits[editKey(line)] || {};
    const match = matches[i];
    const sku = e.sku ?? match.sku;
    const product = skus.find((s) => s.sku === sku);
    const result = toCartons(line, product?.unitsPerCarton);
    const typed = e.cartons !== undefined;
    const typedNumber = typed && /^\d+$/.test(e.cartons!.trim()) ? Number(e.cartons) : 0;
    // Without a product the cartons cannot be checked yet, so do not show a number that may change.
    const cartons = typed ? typedNumber : product ? result.cartons ?? 0 : 0;
    return { line, e, match, sku, product, result, typed, cartons, ready: !!product && cartons > 0 };
  });
  const used = rows.filter((r) => !r.e.leaveOut);
  const notReady = used.filter((r) => !r.ready).length;
  const totalCartons = used.reduce((sum, r) => sum + r.cartons, 0);

  const bySku = new Map<string, typeof used>();
  used.forEach((r) => r.product && bySku.set(r.sku, [...(bySku.get(r.sku) || []), r]));
  const repeated = [...bySku.entries()].filter(([, list]) => list.length > 1);

  const existing: { sameSo?: PickOrder; samePo?: PickOrder } = order ? findExisting(order, orders) : {};
  const customer = order ? matchCustomer(order.customerName, customers) : undefined;
  const canApply = !!order && used.length > 0 && notReady === 0 && !existing.sameSo;

  const handleApply = () => {
    if (!order || !canApply) return;
    const severalPos = order.poNumber.includes(' & ');
    onApply({
      salesOrderNo: order.salesOrderNo,
      poNumber: order.poNumber,
      customerName: customer?.companyName || order.customerName,
      remark: [order.orderDate && `Order date ${order.orderDate}`, order.remark].filter(Boolean).join(' | '),
      // One line per product: the order screens find a line by its SKU.
      items: [...bySku.entries()].map(([sku, list]) => ({
        sku,
        qty: list.reduce((sum, r) => sum + r.cartons, 0),
        remark: [
          ...new Set(
            list.map(({ line }) =>
              [severalPos && line.poNumber, line.uom && line.qtyText && `${line.qtyText} ${line.uom}`, line.remark].filter(Boolean).join(' - ')
            )
          )
        ]
          .filter(Boolean)
          .join('; ')
      }))
    });
  };

  const warning = (message: React.ReactNode, strong = false) => (
    <div
      className={`p-2.5 border rounded-lg text-xs flex items-start space-x-2 ${
        strong ? 'bg-rose-50 border-rose-300 text-rose-800 font-bold' : 'bg-amber-50 border-amber-300 text-amber-900'
      }`}
    >
      <AlertTriangle className="w-4 h-4 shrink-0" />
      <span>{message}</span>
    </div>
  );
  const choiceButton = (key: string | number, label: string, onClick: () => void) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      className="px-2 py-1 bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-300 rounded text-[11px] font-bold text-left cursor-pointer"
    >
      {label}
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div role="dialog" aria-label="Import Order" className="bg-white rounded-2xl shadow-xl border border-slate-200 w-full max-w-6xl max-h-[92vh] flex flex-col overflow-hidden">
        <div className="p-5 bg-gradient-to-r from-slate-900 to-indigo-950 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center space-x-2">
            <FileSpreadsheet className="w-5 h-5 text-indigo-400" />
            <div>
              <h3 className="font-extrabold text-base">Import Order from CSV</h3>
              <p className="text-xs text-slate-300">Bottles and packets are turned into cartons. Nothing is saved until you create the order.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-white p-1 rounded-lg cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <label
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragOver(true);
              }}
              onDragLeave={() => setIsDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragOver(false);
                if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
              }}
              className={`border-2 border-dashed rounded-xl p-4 flex flex-col items-center justify-center text-center cursor-pointer ${
                isDragOver ? 'border-indigo-500 bg-indigo-50' : 'border-slate-300 hover:border-indigo-400 bg-slate-50'
              }`}
            >
              <input
                type="file"
                accept=".csv,.txt"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.[0]) loadFile(e.target.files[0]);
                  e.target.value = ''; // so the same file can be chosen again after a correction
                }}
              />
              <Upload className="w-6 h-6 text-indigo-500 mb-1" />
              <span className="text-xs font-bold text-slate-800">{fileName || 'Click to choose a CSV file, or drop it here'}</span>
              <span className="text-[11px] text-slate-500 mt-0.5">A customer PO, or a month of the Sales Order sheet</span>
            </label>
            <textarea
              rows={4}
              aria-label="Paste cells from Excel"
              value={fileName ? '' : text}
              onChange={(e) => loadText(e.target.value, '')}
              placeholder="Or copy the cells in Excel (from the customer name down to the last product) and paste them here"
              className="w-full bg-slate-50 border border-slate-300 rounded-xl p-3 text-xs font-mono focus:bg-white focus:outline-none focus:border-indigo-500"
            />
          </div>

          {fileError && warning(fileError, true)}
          {text.trim() && !order &&
            warning(
              'No order found. The file needs a heading row with the product (Item Desc, or PRODUCT DESCRIPTION) and the quantity (QTY, CTN, or Order QTY (CTN)), and at least one line with a quantity.',
              true
            )}

          {order && (
            <>
              <div className="flex flex-wrap items-end gap-4 text-xs">
                <div>
                  <label htmlFor="import-order-pick" className="block font-bold text-slate-700 mb-1">
                    {parsed.orders.length > 1 ? `This file has ${parsed.orders.length} orders. Choose one:` : 'Order'}
                  </label>
                  <select
                    id="import-order-pick"
                    value={orderIndex}
                    onChange={(e) => setOrderIndex(Number(e.target.value))}
                    className="px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg font-bold max-w-xl"
                  >
                    {parsed.orders.map((o, i) => {
                      const found = findExisting(o, orders);
                      const tag = found.sameSo ? ' (already in ApexWMS)' : found.samePo ? ' (PO already used)' : o.looksDone ? ' (nothing outstanding)' : '';
                      return (
                        <option key={i} value={i}>
                          {[o.salesOrderNo, o.poNumber || 'No PO number', o.customerName || 'No customer', `${o.lines.length} lines`].filter(Boolean).join(' - ') + tag}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>

              {existing.sameSo && warning(`Sales order ${order.salesOrderNo} is already in ApexWMS, so it cannot be imported again.`, true)}
              {!existing.sameSo && existing.samePo &&
                warning(`PO ${existing.samePo.poNumber} is already used by ${existing.samePo.salesOrderNo || existing.samePo.id} (${existing.samePo.customerName}). Only continue if this is a different order.`)}
              {order.looksDone &&
                warning('The sheet shows nothing outstanding for this order. If it was delivered already, do not import it: creating it would reserve stock again.')}
              {!customer &&
                warning(
                  order.customerName
                    ? `Customer "${order.customerName}" is not in the Customer Directory. You can still go on; check the name in the form.`
                    : 'The file has no customer name. Choose the customer in the form.'
                )}
              {repeated.length > 0 &&
                warning(
                  <>
                    On more than one line, and will be added together:{' '}
                    {repeated.map(([sku, list]) => `${sku} (${list.map((r) => r.cartons || '?').join(' + ')} CTN)`).join(', ')}. If a line was typed twice by mistake, untick it.
                  </>
                )}
              {parsed.notes.map((n) => (
                <p key={n} className="text-[11px] text-slate-500">{n}</p>
              ))}

              <div className="border border-slate-200 rounded-xl overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-100 text-slate-700 font-mono text-[11px] font-bold uppercase">
                    <tr>
                      <th className="p-2.5 w-10">Use</th>
                      <th className="p-2.5 w-1/3">In the file</th>
                      <th className="p-2.5">Product in ApexWMS</th>
                      <th className="p-2.5 w-56">Cartons (CTN)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {rows.map(({ line, e, match, sku, product, result, typed, cartons, ready }) => (
                      <tr key={line.row} className={e.leaveOut ? 'opacity-40' : ready ? '' : 'bg-amber-50'}>
                        <td className="p-2.5 align-top">
                          <input
                            type="checkbox"
                            aria-label={`Use row ${line.row}`}
                            checked={!e.leaveOut}
                            onChange={(ev) => edit(line, { leaveOut: !ev.target.checked })}
                          />
                        </td>
                        <td className="p-2.5 align-top">
                          <div className="font-semibold text-slate-900">{line.description || line.code}</div>
                          <div className="font-mono text-[11px] text-slate-500">
                            {[
                              `Row ${line.row}`,
                              line.description && line.code,
                              line.qtyText && `${line.qtyText} ${line.uom}`.trim(),
                              line.ctnText && `${line.ctnText} CTN`
                            ].filter(Boolean).join(' · ')}
                          </div>
                        </td>
                        <td className="p-2.5 align-top space-y-1.5">
                          <SkuSearchBox
                            skus={skus}
                            value={sku}
                            onChange={(next) => edit(line, { sku: next })}
                            ariaLabel={`Product for row ${line.row}`}
                            className="w-full px-2 py-1 bg-white border border-slate-300 rounded font-mono text-xs font-bold focus:ring-1 focus:ring-indigo-500 focus:outline-none"
                          />
                          {!product && !e.leaveOut && match.reason && (
                            <>
                              <p className="text-[11px] font-semibold text-amber-800">{match.reason}</p>
                              <div className="flex flex-wrap gap-1.5">
                                {match.choices.map((c) => choiceButton(c, `${c} ${skus.find((s) => s.sku === c)?.name || ''}`, () => edit(line, { sku: c })))}
                              </div>
                            </>
                          )}
                        </td>
                        <td className="p-2.5 align-top space-y-1.5">
                          <div className="flex items-center space-x-2">
                            <input
                              type="number"
                              min="1"
                              step="1"
                              aria-label={`Cartons for row ${line.row}`}
                              value={typed ? e.cartons : cartons || ''}
                              onChange={(ev) => edit(line, { cartons: ev.target.value })}
                              className="w-20 px-2 py-1 text-right font-mono font-bold border border-slate-300 rounded focus:ring-1 focus:ring-indigo-500 focus:outline-none"
                            />
                            {ready && !typed && line.uom && line.qty !== undefined && product?.unitsPerCarton && cartons !== line.qty && (
                              <span className="text-[11px] font-mono text-slate-500">{line.qty} ÷ {product.unitsPerCarton}</span>
                            )}
                            {typed && ready && (
                              <button type="button" onClick={() => edit(line, { cartons: undefined })} className="text-[11px] text-indigo-600 underline cursor-pointer">
                                Undo
                              </button>
                            )}
                          </div>
                          {!e.leaveOut && product && !(typed && ready) && result.problem && (
                            <>
                              <p className="text-[11px] font-semibold text-amber-800">{result.problem} Enter the cartons.</p>
                              <div className="flex flex-wrap gap-1.5">
                                {result.choices.map((n) => choiceButton(n, `Use ${n} CTN`, () => edit(line, { cartons: String(n) })))}
                              </div>
                            </>
                          )}
                          {typed && !ready && product && !result.problem && (
                            <p className="text-[11px] font-semibold text-amber-800">Enter a whole number, 1 or more.</p>
                          )}
                          {ready && !typed && result.note && <p className="text-[11px] text-slate-500">{result.note}</p>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>

        <div className="p-4 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <span className="text-xs font-semibold text-slate-700">
            {order && (notReady > 0 ? `${notReady} of ${used.length} lines still need your answer` : `${used.length} lines ready, ${totalCartons} CTN in total`)}
          </span>
          <div className="flex items-center space-x-3">
            <button type="button" onClick={onClose} className="px-4 py-2 border border-slate-300 rounded-xl text-slate-700 text-xs font-bold hover:bg-slate-100 cursor-pointer">
              Cancel
            </button>
            <button
              type="button"
              onClick={handleApply}
              disabled={!canApply}
              className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center space-x-1.5"
            >
              <Check className="w-4 h-4" />
              <span>Fill the Order Form</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
