import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ProductSKU } from '../types/wms';
import { findExactSku, searchSkus, skuLabel } from '../utils/skuSearch';

interface SkuSearchBoxProps {
  skus: ProductSKU[];
  /** Chosen SKU code, or '' while no product is chosen. */
  value: string;
  /** Called with a SKU code from the list, or '' when the text no longer names a product. */
  onChange: (sku: string) => void;
  className?: string;
  ariaLabel?: string;
}

const MAX_SHOWN = 50;
const LIST_HEIGHT = 288;

/** Type-to-search product box. Only products in `skus` can be chosen; anything else blocks the form. */
export const SkuSearchBox: React.FC<SkuSearchBoxProps> = ({
  skus,
  value,
  onChange,
  className = '',
  ariaLabel = 'Product SKU'
}) => {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastSent = useRef(value);

  // The text being typed. null = nothing being typed, so show the chosen product.
  const [typed, setTyped] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [listStyle, setListStyle] = useState<React.CSSProperties>({});

  const chosen = useMemo(() => skus.find((s) => s.sku === value), [skus, value]);
  const text = typed ?? (chosen ? skuLabel(chosen) : value);
  const matches = useMemo(() => searchSkus(skus, typed ?? ''), [skus, typed]);
  const shown = matches.slice(0, MAX_SHOWN);

  let problem = '';
  if (!chosen) {
    if (!text.trim()) problem = 'Please choose a product.';
    else if (typed === null || matches.length === 0) problem = 'Product not found. Please choose one from the list.';
    else problem = 'Please choose a product from the list.';
  }
  // An unknown product is reported at once; an unfinished search only after leaving the box.
  const showProblem = !!problem && (touched || (!!text.trim() && skus.length > 0 && (typed === null || matches.length === 0)));

  // The browser refuses to submit the form while this message is set.
  useEffect(() => {
    inputRef.current?.setCustomValidity(problem);
  }, [problem]);

  // The form chose another product itself (e.g. from a sales order): drop the typed text.
  useEffect(() => {
    if (value !== lastSent.current) {
      lastSent.current = value;
      setTyped(null);
      setTouched(false);
    }
  }, [value]);

  // The list is drawn on top of the page, because the pop-up windows cut off anything outside their edges.
  useLayoutEffect(() => {
    if (!isOpen) return;
    const place = () => {
      const box = inputRef.current?.getBoundingClientRect();
      if (!box) return;
      const below = window.innerHeight - box.bottom - 12;
      const above = box.top - 12;
      const openUp = below < 160 && above > below;
      const width = Math.min(Math.max(box.width, 320), window.innerWidth - 16);
      setListStyle({
        position: 'fixed',
        left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)),
        width,
        maxHeight: Math.min(LIST_HEIGHT, openUp ? above : below),
        ...(openUp ? { bottom: window.innerHeight - box.top + 4 } : { top: box.bottom + 4 })
      });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [isOpen]);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const send = (sku: string) => {
    lastSent.current = sku;
    if (sku !== value) onChange(sku);
  };

  const open = () => {
    if (isOpen) return;
    setActiveIndex(-1);
    setIsOpen(true);
  };

  const choose = (s: ProductSKU) => {
    send(s.sku);
    setTyped(null);
    setTouched(false);
    setIsOpen(false);
  };

  const handleType = (next: string) => {
    setTyped(next);
    setTouched(false);
    setIsOpen(true);
    setActiveIndex(next.trim() ? 0 : -1);
    // A code typed or scanned in full counts as chosen; any other text clears the earlier choice.
    send(findExactSku(skus, next)?.sku || '');
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) return open();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((i) => Math.max(0, Math.min(shown.length - 1, i + step)));
    } else if (e.key === 'Enter' && isOpen && shown[activeIndex]) {
      e.preventDefault(); // choose the product, don't submit the form yet
      choose(shown[activeIndex]);
    } else if (e.key === 'Escape') {
      setIsOpen(false);
    }
  };

  const handleBlur = () => {
    setIsOpen(false);
    setTouched(true);
    if (chosen) setTyped(null);
  };

  // The form was refused: show our own message instead of the browser's bubble, which would cover the list.
  const handleInvalid = (e: React.FormEvent<HTMLInputElement>) => {
    e.preventDefault();
    setTouched(true);
    setIsOpen(false);
    const input = e.currentTarget;
    if (input.form?.querySelector('input:invalid, select:invalid, textarea:invalid') !== input) return;
    setTimeout(() => {
      input.focus();
      setIsOpen(false); // the message sits where the list would open
    });
  };

  return (
    <div>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={isOpen && shown[activeIndex] ? `${listId}-${activeIndex}` : undefined}
        aria-invalid={showProblem}
        autoComplete="off"
        spellCheck={false}
        placeholder="Type SKU code or product name..."
        value={text}
        onChange={(e) => handleType(e.target.value)}
        onFocus={(e) => {
          e.target.select();
          open();
        }}
        onClick={open}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        onInvalid={handleInvalid}
        className={`${className} ${showProblem ? 'border-rose-500! bg-rose-50!' : ''}`}
      />
      {showProblem && (
        <p role="alert" className="mt-1 text-[11px] font-semibold text-rose-600">
          {problem}
        </p>
      )}
      {isOpen &&
        createPortal(
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            style={listStyle}
            onMouseDown={(e) => e.preventDefault()} // keep the cursor in the text box
            className="z-[70] overflow-y-auto bg-white border border-slate-300 rounded-lg shadow-2xl text-xs text-slate-900"
          >
            {shown.map((s, i) => (
              <div
                key={s.sku}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === activeIndex}
                onClick={() => choose(s)}
                onMouseMove={() => i !== activeIndex && setActiveIndex(i)}
                className={`px-3 py-2 cursor-pointer border-b border-slate-100 flex items-center justify-between gap-3 ${
                  i === activeIndex ? 'bg-blue-100' : s.sku === value ? 'bg-slate-100' : ''
                }`}
              >
                <span className="min-w-0">
                  <span className="font-mono font-bold">{s.sku}</span>
                  <span className="block text-slate-600">{s.name}</span>
                </span>
                <span className="shrink-0 text-[11px] text-slate-500">
                  Stock: {s.exactQty ?? s.currentQty ?? 0} {s.unit}
                </span>
              </div>
            ))}
            {matches.length === 0 && <div className="px-3 py-2.5 font-semibold text-rose-600">{problem || 'No matching product.'}</div>}
            {matches.length > MAX_SHOWN && (
              <div className="px-3 py-2 text-[11px] text-slate-500 bg-slate-50">
                Showing {MAX_SHOWN} of {matches.length} products. Type more to narrow the list.
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
};
