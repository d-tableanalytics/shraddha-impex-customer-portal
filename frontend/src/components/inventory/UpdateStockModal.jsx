import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Save, ArrowRight, AlertTriangle } from 'lucide-react';
import toast from 'react-hot-toast';

import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { inventoryApi } from '../../services/inventory';
import { SkuPricingPanel } from './SkuPricingPanel';

/**
 * Update Stock — the one hand-operated write into the ledger.
 *
 * The operator types the figure stock SHOULD be; the server works out the
 * difference and posts it as an ADJUSTMENT movement. Nothing here overwrites a
 * balance, so the correction is attributable and reversible.
 *
 * Two things this screen insists on:
 *
 *   1. The "before" figure is fetched when the dialog opens, never taken from
 *      the list row behind it. A row rendered minutes ago would turn a correct
 *      target into a wrong delta, silently.
 *
 *   2. The resulting figure and the delta are shown BEFORE the button is
 *      pressed. "Set to 60" reads harmlessly next to a row showing 355 until
 *      you see it spelled out as −295.
 *
 * The dialog also carries the SKU's PRICING, as a second tab. The two are
 * separate writes with separate permissions — ADJUST_STOCK posts to the ledger,
 * MANAGE_PRICING changes Product.prices — so each tab is offered only to a
 * holder, and saving one never touches the other.
 *
 * Inventory Master opens it from a row button PER ACTION (Update Stock, Update
 * Pricing) and names the one it wants through `initialTab`; the tab strip is
 * still there for a user holding both, so landing on one is never a dead end.
 */

const inputCls =
  'w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg shadow-sm outline-none ' +
  'focus:border-primary-500 focus:ring-1 focus:ring-primary-500';

const Stat = ({ label, value, tone = 'text-slate-900' }) => (
  <div className="bg-slate-50/70 p-3 rounded-lg border border-slate-100">
    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">{label}</span>
    <span className={`block text-lg font-black tabular-nums ${tone}`}>{value}</span>
  </div>
);

const TABS = [
  ['stock', 'Stock'],
  ['pricing', 'Pricing'],
];

export const UpdateStockModal = ({
  open, skuCode, brand, onClose, onDone, canAdjust = true, canPrice = false,
  initialTab = 'stock',
}) => {
  /*
   * Which panel this opening lands on. The caller asks for one — Inventory
   * Master has a row button per action — but a permission the user does not
   * hold is never honoured here: the dialog opens on what they may actually
   * do, which is also all the server would accept.
   */
  const firstTab = (initialTab === 'pricing' && canPrice) || !canAdjust ? 'pricing' : 'stock';
  const [tab, setTab] = useState(firstTab);
  const [pricingBusy, setPricingBusy] = useState(false);
  const onPricingBusy = useCallback((busy) => setPricingBusy(busy), []);
  /*
   * Land on the requested panel from the FIRST frame of an opening, not from
   * an effect afterwards — the stock side fetches on `tab === 'stock'`, so a
   * frame on the wrong tab would read a position nobody asked for. Adjusting
   * state during render (rather than in an effect) is what React prescribes
   * for this; the extra render is discarded before anything is committed.
   */
  const session = open ? `${skuCode}|${brand}|${initialTab}` : null;
  const [openedFor, setOpenedFor] = useState(session);
  if (openedFor !== session) {
    setOpenedFor(session);
    // Only on an opening. Closing leaves the tab alone, so the panel does not
    // visibly swap under the dialog's exit animation.
    if (session !== null) setTab(firstTab);
  }

  // Switching tabs must not throw away what was typed. A panel opened once
  // stays mounted (hidden) until the dialog closes, and the stock position is
  // read once per opening — re-reading it on every switch used to reset the
  // figure being entered.
  const [pricingVisited, setPricingVisited] = useState(false);
  useEffect(() => {
    if (!open) setPricingVisited(false);
    else if (tab === 'pricing') setPricingVisited(true);
  }, [open, tab]);
  const stockLoadedFor = useRef(null);
  useEffect(() => { if (!open) stockLoadedFor.current = null; }, [open]);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(null);
  const [loadError, setLoadError] = useState(null);

  const [mode, setMode] = useState('set');
  const [qty, setQty] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => {
    if (!open || !skuCode || !brand || tab !== 'stock') return undefined;
    const key = `${skuCode}::${brand}`;
    if (stockLoadedFor.current === key) return undefined;
    stockLoadedFor.current = key;

    let cancelled = false;
    let finished = false;
    setLoading(true);
    setLoadError(null);
    setPreview(null);
    setMode('set');
    setQty('');
    setNote('');

    inventoryApi
      .getAdjustmentPreview(skuCode, brand)
      .then((data) => {
        if (cancelled) return;
        setPreview(data);
        // Pre-filling with the current figure makes "set" the safe default —
        // submitting without editing is refused as a no-op rather than
        // accidentally zeroing the SKU.
        setQty(String(data.balance.onHand));
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err.response?.data?.message || 'Could not read the current stock position.');
      })
      .finally(() => { finished = true; if (!cancelled) setLoading(false); });

    // Only a read cut off before it finished is retried. React also runs this
    // on a plain tab switch, and a completed read must survive that — or the
    // figure being typed would be reset on the way back.
    return () => {
      cancelled = true;
      if (!finished && stockLoadedFor.current === key) stockLoadedFor.current = null;
    };
  }, [open, skuCode, brand, tab]);

  const before = preview?.balance.onHand ?? 0;
  const reserved = preview?.balance.reserved ?? 0;

  const { delta, after, problem } = useMemo(() => {
    if (qty === '' || qty === '-') return { delta: null, after: null, problem: null };
    const n = Number(qty);
    if (!Number.isFinite(n)) return { delta: null, after: null, problem: 'Enter a number.' };
    if (!Number.isInteger(n)) return { delta: null, after: null, problem: 'Stock is tracked in whole units.' };

    const d = mode === 'set' ? n - before : n;
    const a = before + d;

    if (d === 0) return { delta: 0, after: a, problem: 'That is the current figure — nothing would change.' };

    // Two different reasons a reduction fails, and they need different wording.
    // "Stock cannot go negative" against a SKU holding nothing reads as "you may
    // not type a minus sign", which is not what is being refused — the minus
    // sign is fine, there is simply nothing on the shelf to take.
    if (a < 0 && before === 0) {
      return {
        delta: d,
        after: a,
        problem: 'There is no stock on hand to deduct. Add stock first, or use "Set to" to record a figure.',
      };
    }
    if (a < 0) {
      return {
        delta: d,
        after: a,
        problem: `Only ${before.toLocaleString()} on hand, so ${Math.abs(d).toLocaleString()} cannot be deducted.`,
      };
    }
    if (a < reserved) {
      return {
        delta: d,
        after: a,
        problem: `${reserved} reserved against live bookings — on hand cannot drop below that.`,
      };
    }
    return { delta: d, after: a, problem: null };
  }, [qty, mode, before, reserved]);

  const ready = !problem && delta !== null && delta !== 0 && !saving;

  const submit = async () => {
    if (!ready) return;
    setSaving(true);
    try {
      const res = await inventoryApi.adjustStock(skuCode, {
        brand,
        locationCode: preview.locationCode,
        mode,
        quantity: Number(qty),
        note: note.trim() || null,
      });
      toast.success(res.message || 'Stock updated.');
      onDone?.(res.data);
      onClose?.();
    } catch (err) {
      toast.error(err.response?.data?.message || 'The stock update failed.');
    } finally {
      setSaving(false);
    }
  };

  return (
    // Not closable while the stock write is in flight: closing would leave the
    // user unsure whether it landed.
    <Modal
      isOpen={open}
      onClose={saving || pricingBusy ? () => {} : onClose}
      title={`Update ${tab === 'pricing' ? 'Pricing' : 'Stock'} — ${skuCode ?? ''}`}
      size="md"
    >
      {canAdjust && canPrice && (
        <div className="flex gap-1 p-1 mb-4 rounded-lg bg-slate-100" role="tablist">
          {TABS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              disabled={saving || pricingBusy}
              onClick={() => setTab(value)}
              className={`flex-1 px-3 py-1.5 text-xs font-bold rounded-md transition-colors ${
                tab === value ? 'bg-white text-primary-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {pricingVisited && open && skuCode && brand && (
        <div hidden={tab !== 'pricing'}>
          <SkuPricingPanel
            skuCode={skuCode}
            brand={brand}
            onClose={onClose}
            onDone={onDone}
            onBusyChange={onPricingBusy}
          />
        </div>
      )}

      <div hidden={tab !== 'stock'}>
      {loading ? (
        <div className="flex items-center justify-center py-12 text-slate-500">
          <Loader2 size={18} className="animate-spin mr-2" /> Reading current position…
        </div>
      ) : loadError ? (
        <div className="p-3 rounded-lg bg-error-50 border border-error-200 text-sm text-error-700">{loadError}</div>
      ) : preview && (
        <div className="flex flex-col gap-4">
          <div>
            <p className="text-xs text-slate-500">
              {preview.itemDescription || preview.skuCode} · {preview.brand}
            </p>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <Stat label="On Hand" value={before.toLocaleString()} />
            <Stat label="Reserved" value={reserved.toLocaleString()} tone="text-slate-600" />
            <Stat label="Available" value={(before - reserved).toLocaleString()} tone="text-primary-700" />
          </div>

          <div className="flex gap-2">
            {[
              ['set', 'Set to'],
              ['delta', 'Adjust by'],
            ].map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => { setMode(value); setQty(value === 'set' ? String(before) : ''); }}
                className={`flex-1 px-3 py-2 text-xs font-bold rounded-lg border transition-colors ${
                  mode === value
                    ? 'bg-primary-50 border-primary-300 text-primary-700'
                    : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-50'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-1.5">
            <label className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">
              {mode === 'set' ? 'New stock figure' : 'Change (use a minus sign to reduce)'}
            </label>
            <input
              type="number"
              step="1"
              autoFocus
              className={inputCls}
              value={qty}
              onChange={(e) => setQty(e.target.value)}
              placeholder={mode === 'set' ? String(before) : 'e.g. -5'}
            />
          </div>

          {/* The consequence, spelled out before it is committed. */}
          {delta !== null && delta !== 0 && (
            <div className={`flex items-center justify-center gap-3 p-3 rounded-lg border ${
              problem ? 'bg-error-50 border-error-200' : 'bg-slate-50 border-slate-200'
            }`}>
              <span className="text-lg font-black tabular-nums text-slate-400">{before.toLocaleString()}</span>
              <ArrowRight size={16} className="text-slate-400" />
              <span className={`text-lg font-black tabular-nums ${problem ? 'text-error-700' : 'text-slate-900'}`}>
                {after.toLocaleString()}
              </span>
              <span className={`px-2 py-1 rounded-md text-xs font-bold ${
                delta > 0 ? 'bg-success-100 text-success-700' : 'bg-warning-100 text-warning-800'
              }`}>
                {delta > 0 ? '+' : ''}{delta.toLocaleString()}
              </span>
            </div>
          )}

          {problem && (
            <div className="flex gap-2 p-3 rounded-lg bg-error-50 border border-error-200 text-xs text-error-700">
              <AlertTriangle size={14} className="shrink-0 mt-px" />
              <span>{problem}</span>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">Note (optional)</label>
            <input
              className={inputCls}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What happened?"
            />
          </div>

          <p className="text-[11px] text-slate-400">
            This posts an adjustment movement to the stock ledger against your name. Balances,
            health bands and alerts update immediately, and the entry can be reversed but never
            deleted.
          </p>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button onClick={submit} disabled={!ready}>
              {saving ? <Loader2 size={15} className="mr-2 animate-spin" /> : <Save size={15} className="mr-2" />}
              Post adjustment
            </Button>
          </div>
        </div>
      )}
      </div>
    </Modal>
  );
};

export default UpdateStockModal;
