import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Unauthorized } from '../../components/common/Unauthorized';
import {
  Boxes, Search, AlertCircle, X, Save, Loader2, Layers, PackagePlus, Upload, Trash2,
  Pencil, Check, Activity, Tags, IndianRupee,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import toast from 'react-hot-toast';

import { Card, CardContent } from '../../components/ui/Card';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { Pagination } from '../../components/ui/Pagination';
import { TableSkeleton } from '../../components/ui/TableSkeleton';
import { PageHeader } from '../../components/common/PageHeader';
import { BulkPlanningEditor } from '../../components/inventory/BulkPlanningEditor';
import { UpdateStockModal } from '../../components/inventory/UpdateStockModal';
import { ExportButton } from '../../components/inventory/ExportButton';
import { SkuLookupModal } from '../../components/inventory/SkuLookupModal';
import { AddSkuModal } from '../../components/inventory/AddSkuModal';
import { DeleteSkuModal } from '../../components/inventory/DeleteSkuModal';
import { inventoryApi } from '../../services/inventory';
import { bandLabel } from '../../utils/inventoryFormat';
import { useInventoryStore } from '../../store/inventoryStore';
import { useUserStore } from '../../store/userStore';
import { allowedBrands } from '../../utils/brandAccess';
import {
  canOpenInventoryMaster, canEditPlanning, canEditBoxNo, canAdjustStock, canManagePricing,
  hasPermission, PERMISSIONS, canAction,
} from '../../utils/permissions';

/** Where the Inventory Health Check button goes: the existing health screen. */
export const INVENTORY_HEALTH_PATH = '/inventory/health';

/**
 * Whether to offer the Inventory Health Check button: the SAME cell the
 * /inventory/health route is guarded by (ModuleRoute inventory.health.view),
 * so the button never leads to an access-denied screen. An older server sends
 * no grants; the route then lets everyone through, and so does this.
 */
export const canOpenInventoryHealth = (user) =>
  !Array.isArray(user?.grants) || canAction(user, 'inventory', 'health', 'view');

/** Where the Add Brands button goes: the existing Brands management screen. */
export const BRANDS_PATH = '/inventory/brands';

/**
 * Whether to offer the Add Brands button: the cell the /inventory/brands route
 * is guarded by (inventory.brands.view). On an older server that sends no
 * grants, the permission behind that cell — configure_inventory, Admin-only
 * by default — so the button is not offered to everyone in that window.
 */
export const canOpenBrands = (user) => (Array.isArray(user?.grants)
  ? canAction(user, 'inventory', 'brands', 'view')
  : hasPermission(user, PERMISSIONS.CONFIGURE_INVENTORY));
import { onStockUpdated } from '../../services/socketService';

/**
 * Inventory Master — IMS Module M1, blueprint screen S1 (basic).
 *
 * Deliberately shows NO health band, Max Level or Available % — those are
 * derived values owned by Module M4, and a half-computed band would be worse
 * than none. What it does show is `hasPlanningInputs`, because roughly 90% of
 * the catalogue is missing the lead time or consumption figures the health
 * calculation will need, and that data-cleanup worklist is the most actionable
 * thing available before M4 lands.
 *
 * Left for later modules: stock movements, adjustments, counts, export.
 */

const SORT_OPTIONS = [
  { value: 'sku-asc', label: 'SKU (A–Z)' },
  { value: 'sku-desc', label: 'SKU (Z–A)' },
  { value: 'stock-desc', label: 'Stock (high to low)' },
  { value: 'stock-asc', label: 'Stock (low to high)' },
  { value: 'updated-desc', label: 'Recently updated' },
];

const STATUS_STYLES = {
  Active: 'bg-success-50 text-success-700',
  Inactive: 'bg-slate-100 text-slate-600',
  Discontinued: 'bg-error-50 text-error-600',
};

const SEASONS = ['Low', 'Normal', 'Peak'];

/** Read-only balance tile. Values come from the legacy product fields until M3. */
const Balance = ({ label, value, accent }) => (
  <div className="flex flex-col bg-slate-50/70 p-3 rounded-lg border border-slate-100">
    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">{label}</span>
    <span className={`text-base font-black ${accent || 'text-slate-800'}`}>{value}</span>
  </div>
);

/**
 * One button in the row's Action column. The two are STACKED, not side by side.
 *
 * Stacking is what keeps the column narrow: one above the other it costs the
 * width of the WIDER label (~110px) instead of the sum of both (~220px), which
 * is roughly what the single button it replaced already took. That is why the
 * labels can stay written out at every width — a table of ten columns has no
 * room to spend twice over, and this is the arrangement that doesn't.
 *
 * Deliberately smaller than a `Button`, and sized so the pair clears 48px
 * together: the row is 64px tall already (the SKU cell carries a description
 * under the code), so a tight stack adds no row height to most of the table.
 * `leading-4` is load-bearing — without it each button inherits the table's
 * 20px line box and the pair outgrows the row.
 */
const RowAction = ({ icon: Icon, label, title, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    title={title}
    className="inline-flex items-center gap-1.5 px-2 py-[3px] rounded-md text-[11px] font-bold leading-4
               text-slate-600 border border-slate-200 bg-white hover:bg-primary-50
               hover:text-primary-700 hover:border-primary-300 transition-colors"
  >
    <Icon size={12} className="shrink-0" />
    {label}
  </button>
);

/**
 * Detail + planning editor. Balance fields are shown but never editable — they
 * move only through the stock ledger (BR-03), and the server rejects them here
 * regardless of what the UI offers.
 */
const DetailPanel = ({
  item, onClose, canEdit, canEditBox, canDelete, onDelete,
  onRename, renamingSaving, onSave, saving,
}) => {
  const [form, setForm] = useState(null);
  // Renaming the code is its own small mode in the header, separate from the
  // form's Save — the two have different rules and different failure modes.
  const [renaming, setRenaming] = useState(false);
  const [newCode, setNewCode] = useState('');

  useEffect(() => {
    // A different SKU is a different code — without this, opening another row
    // while renaming would offer the previous one's code for the new row.
    setRenaming(false);
    setNewCode(item?.skuCode ?? '');
    if (!item) { setForm(null); return; }
    setForm({
      description: item.description || '',
      msilCode: item.msilCode || '',
      uom: item.uom || 'PCS',
      leadTime: item.planning.leadTime ?? 0,
      safetyFactor: item.planning.safetyFactor ?? 0,
      moq: item.moq ?? 0,
      currentSeason: item.planning.currentSeason || 'Normal',
      dacLow: item.planning.dailyAvgConsumption.low ?? 0,
      dacNormal: item.planning.dailyAvgConsumption.normal ?? 0,
      dacPeak: item.planning.dailyAvgConsumption.peak ?? 0,
      status: item.status,
      boxNo: item.boxNo || '',
      vendorName: item.vendorName || '',
    });
  }, [item]);

  if (!item || !form) return null;

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const handleSave = () => {
    onSave({
      /*
       * WHICH PRODUCT THIS SAVE IS FOR, not a field being set.
       *
       * A SKU code is unique only per brand, and this payload is what moves the
       * MSIL code — the field every booking, indent and document now reads back
       * from the master. Sent without a brand, a code two brands share left the
       * server to pick one, so the edit could land on the other brand's
       * product. `brand` is not in PLANNING_FIELDS, so it only ever selects.
       */
      brand: item.brand,
      description: form.description || null,
      uom: form.uom,
      leadTime: Number(form.leadTime),
      safetyFactor: Number(form.safetyFactor),
      moq: Number(form.moq),
      currentSeason: form.currentSeason,
      dailyAvgConsumption: {
        low: Number(form.dacLow),
        normal: Number(form.dacNormal),
        peak: Number(form.dacPeak),
      },
      status: form.status,
      // Omitted entirely for a non-admin rather than sent unchanged, so a
      // planning save never depends on the server tolerating a field the
      // caller is not allowed to set.
      ...(canEditBox ? { boxNo: form.boxNo || null } : {}),
      // Trimmed, and an emptied field is sent as null rather than '' so that
      // clearing a code and never having had one read identically downstream.
      // Case is left exactly as typed: the server compares codes
      // case-insensitively when checking for a clash but stores what it is
      // given, and upper-casing here would make this screen disagree with the
      // code the Fresh Inventory import wrote.
      msilCode: form.msilCode.trim() || null,
      vendorName: form.vendorName || null,
    });
  };

  return (
    <motion.aside
      initial={{ x: '100%' }}
      animate={{ x: 0 }}
      exit={{ x: '100%' }}
      transition={{ type: 'spring', stiffness: 320, damping: 34 }}
      className="fixed right-0 top-0 h-full w-full max-w-xl bg-white border-l border-slate-200 shadow-enterprise-lg z-50 flex flex-col"
    >
      <div className="px-6 py-4 border-b border-slate-100 bg-slate-50/50 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[11px] font-bold text-slate-400 uppercase tracking-widest">
            {item.brand}
          </p>
          {/* The SKU CODE is the business key, so it is edited here on its own
              rather than as another field in the form below — it is refused for
              a SKU anything has transacted against, and on success the item's
              identity changes, which the page has to follow. */}
          {renaming ? (
            <div className="flex items-center gap-1.5">
              <input
                value={newCode}
                onChange={(e) => setNewCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onRename(newCode);
                  if (e.key === 'Escape') { setRenaming(false); setNewCode(item.skuCode); }
                }}
                autoFocus
                aria-label="New SKU code"
                className="min-w-0 flex-1 px-2 py-1 text-base font-mono font-bold bg-white border border-primary-400 rounded-lg outline-none focus:ring-1 focus:ring-primary-500"
              />
              <button
                onClick={() => onRename(newCode)}
                disabled={renamingSaving || !newCode.trim() || newCode.trim() === item.skuCode}
                className="p-1.5 rounded-lg text-success-600 hover:bg-success-50 disabled:opacity-40 disabled:pointer-events-none"
                title="Save the new code"
              >
                {renamingSaving ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
              </button>
              <button
                onClick={() => { setRenaming(false); setNewCode(item.skuCode); }}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100"
                title="Cancel"
              >
                <X size={16} />
              </button>
            </div>
          ) : (
            <h3 className="text-lg font-black text-slate-900 truncate flex items-center gap-1.5">
              <span className="truncate">{item.skuCode}</span>
              {canEdit && (
                <button
                  onClick={() => { setNewCode(item.skuCode); setRenaming(true); }}
                  className="p-1 rounded-lg text-slate-300 hover:text-primary-600 hover:bg-primary-50 transition-colors shrink-0"
                  title="Change the SKU code"
                >
                  <Pencil size={14} />
                </button>
              )}
            </h3>
          )}
          {item.msilCode && !renaming && (
            <p className="text-xs font-semibold text-slate-500">MSIL {item.msilCode}</p>
          )}
        </div>
        <button
          onClick={onClose}
          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors shrink-0"
        >
          <X size={18} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-6 flex flex-col gap-6">
        <div>
          <h4 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Balances
          </h4>
          <div className="grid grid-cols-2 gap-3">
            <Balance label="On Hand" value={item.balances.onHand} />
            <Balance label="Reserved" value={item.balances.reserved} />
            <Balance label="Available" value={item.balances.available} accent="text-primary-700" />
            <Balance label="In Transit" value={item.balances.inTransit} />
          </div>
          <p className="text-[11px] text-slate-400 mt-2 leading-relaxed">
            Read-only. Balances change only through stock movements, which arrive
            with the stock ledger module.
          </p>
        </div>

        <div>
          <h4 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Planning inputs
          </h4>
          {!item.hasPlanningInputs && (
            <div className="flex items-start gap-2 mb-4 p-3 rounded-lg bg-warning-50 border border-warning-200">
              <AlertCircle size={16} className="text-warning-600 shrink-0 mt-0.5" />
              <p className="text-xs text-warning-800 leading-relaxed">
                This SKU is missing a lead time or a daily consumption figure for its
                current season, so no stock target can be calculated for it yet.
              </p>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <Input
              label="Lead Time (days)" type="number" min="0"
              value={form.leadTime} onChange={set('leadTime')} disabled={!canEdit}
            />
            <Input
              label="Safety Factor" type="number" min="0" step="0.01"
              value={form.safetyFactor} onChange={set('safetyFactor')} disabled={!canEdit}
            />

            <div className="w-full flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700 select-none">
                Current Season
              </label>
              <select
                value={form.currentSeason} onChange={set('currentSeason')} disabled={!canEdit}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg shadow-sm outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50 disabled:text-slate-500"
              >
                {SEASONS.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <Input label="Multiple" type="number" min="0" value={form.moq} onChange={set('moq')} disabled={!canEdit} />

            <Input
              label="Daily Avg (Low)" type="number" min="0" step="0.0001"
              value={form.dacLow} onChange={set('dacLow')} disabled={!canEdit}
            />
            <Input
              label="Daily Avg (Normal)" type="number" min="0" step="0.0001"
              value={form.dacNormal} onChange={set('dacNormal')} disabled={!canEdit}
            />
            <Input
              label="Daily Avg (Peak)" type="number" min="0" step="0.0001"
              value={form.dacPeak} onChange={set('dacPeak')} disabled={!canEdit}
            />
            <Input label="Unit of Measure" value={form.uom} onChange={set('uom')} disabled={!canEdit} />
          </div>
        </div>

        <div>
          <h4 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Identity
          </h4>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <Input
                label="Description" value={form.description} onChange={set('description')}
                disabled={!canEdit} placeholder="Optional — falls back to the SKU code"
              />
            </div>
            {/* THE MSIL CODE IS EDITABLE HERE, unlike the SKU code above it.
                Nothing stores it as a foreign key, so changing it is an
                ordinary field save rather than the identity change renaming a
                SKU is - which is why it belongs in this form and the SKU code
                does not. The server refuses a code already on another SKU, and
                adds a new one to the allowlist that booking checks. */}
            <Input
              label="MSIL Code"
              // The shared Input renders its label unlinked (no htmlFor/id), so
              // the visible label alone names nothing for a screen reader. The
              // SKU rename field above does the same thing for the same reason.
              aria-label="MSIL Code"
              value={form.msilCode}
              onChange={set('msilCode')}
              disabled={!canEdit}
              placeholder={canEdit ? 'e.g. MA0LW004000 — blank if none' : undefined}
            />
            <Input
              label="Box No"
              value={form.boxNo}
              onChange={set('boxNo')}
              disabled={!canEditBox}
              placeholder={canEditBox ? 'e.g. B-12' : undefined}
            />
            <Input label="Vendor" value={form.vendorName} onChange={set('vendorName')} disabled={!canEdit} />

            <div className="w-full flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700 select-none">Status</label>
              <select
                value={form.status} onChange={set('status')} disabled={!canEdit}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg shadow-sm outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50 disabled:text-slate-500"
              >
                {['Active', 'Inactive', 'Discontinued'].map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
          </div>
          <p className="text-[11px] text-slate-400 mt-2 leading-relaxed">
            A SKU still holding or owing stock cannot be deactivated.
          </p>
          {/* Said plainly, because both consequences are invisible from this
              screen: the Fresh Inventory sheet finds a product BY its MSIL
              code, and booking checks the code against a separate allowlist. */}
          {canEdit && (
            <p className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
              The MSIL Code is how the Fresh Inventory import recognises this SKU,
              so changing it changes which sheet rows land on it. Two SKUs cannot
              share one code. A new code is accepted for ordering automatically;
              one that was deliberately deactivated stays deactivated.
            </p>
          )}
          {/* The box number is the one field on this panel the warehouse acts
              on directly, so both the "who" and the "when" are stated rather
              than left to a disabled input to imply. */}
          <p className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
            {canEditBox
              ? 'Box No should stay put once mapped — change it only when the packing '
                + 'itself changes, such as a different quantity per box or box size. '
                + 'Every PO raised after the change quotes the new box number.'
              : 'Box No is maintained by an administrator. It appears here, on POs '
                + 'and on the sales desk, but cannot be edited from this screen.'}
          </p>
        </div>
      </div>

      {(canEdit || canDelete) && (
        <div className="px-6 py-4 border-t border-slate-100 bg-slate-50/50 flex items-center gap-2">
          {/* Left, away from Save, and only for the permission that governs it.
              The dialog behind it checks what uses the SKU before offering to
              remove anything. */}
          {canDelete && (
            <Button variant="danger" size="sm" onClick={() => onDelete(item)}>
              <Trash2 size={15} className="mr-2" />Delete SKU
            </Button>
          )}
          <div className="ml-auto flex gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>Cancel</Button>
            {canEdit && (
              <Button size="sm" onClick={handleSave} loading={saving}>
                {!saving && <Save size={15} className="mr-2" />}
                Save Changes
              </Button>
            )}
          </div>
        </div>
      )}
    </motion.aside>
  );
};

export const InventoryMaster = () => {
  const { user } = useUserStore();
  const navigate = useNavigate();
  const {
    items, total, catalogueTotal, loading, error,
    filters, setFilters, fetchItems,
    selected, detailLoading, openItem, closeItem, savePlanning,
  } = useInventoryStore();

  // Seeded from the search the store still holds. The filters (search, brand,
  // status, sort, page) live in the inventory store and survive leaving the
  // page — to Inventory Health or Brands and back. The box used to start empty
  // regardless, so on return the list was still filtered by the old term while
  // the box showed nothing, and `filtering` below never settled.
  const [searchTerm, setSearchTerm] = useState(() => filters.search || '');

  // True from the first keystroke, not only once the request is in flight.
  // The search box waits 300ms before firing, and during that pause the old
  // rows sat there looking like the filter had been ignored. This spans the
  // debounce window and the request as one continuous "working" state.
  const filtering = loading || searchTerm !== filters.search;
  const [saving, setSaving] = useState(false);

  // Bulk selection. Held as SKU codes rather than row indexes so a selection
  // survives a re-sort or a refetch — the identity of a row is its SKU, not its
  // position in the current page.
  const [picked, setPicked] = useState(() => new Set());
  const [bulkOpen, setBulkOpen] = useState(false);

  // The SKU whose stock is being adjusted, or null. Held as {skuCode, brand}
  // because the adjustment endpoint is brand-scoped and the same SKU code can
  // exist under more than one brand.
  const [adjusting, setAdjusting] = useState(null);
  const [lookupOpen, setLookupOpen] = useState(false);
  // The two ends of a SKU's life. Editing is the detail panel, which
  // already existed; these are creating one and removing one.
  const [addOpen, setAddOpen] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const [renamingCode, setRenamingCode] = useState(false);

  const togglePick = (skuCode) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(skuCode)) next.delete(skuCode); else next.add(skuCode);
    return next;
  });

  const pageSkus = items.map((i) => i.skuCode);
  const allOnPagePicked = pageSkus.length > 0 && pageSkus.every((s) => picked.has(s));

  // The header checkbox selects EVERY SKU matching the current filter, not just
  // the rows on screen — the filter is what the user has already told us they
  // mean. It fetches the matching codes rather than assuming the page is all
  // there is, so a selection of 8,000 is real rather than a promise the bulk
  // editor would have to make good on later.
  //
  // The count is stated in the toolbar before any action is possible, and the
  // server refuses a filter matching more than 10,000.
  const [selectingAll, setSelectingAll] = useState(false);

  const toggleAllMatching = async () => {
    if (picked.size > 0) { setPicked(new Set()); return; }
    setSelectingAll(true);
    try {
      const { skuCodes } = await inventoryApi.listItemCodes({
        search: filters.search, brand: filters.brand,
        status: filters.status,
      });
      setPicked(new Set(skuCodes));
      if (skuCodes.length) toast.success(`${skuCodes.length.toLocaleString()} SKU(s) selected.`);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not select every matching SKU.');
    } finally {
      setSelectingAll(false);
    }
  };

  // One fetch on mount, then one per settled search term.
  //
  // Previously a mount effect called fetchItems() while a separate debounce
  // effect also fired setFilters({search: ''}) 300ms later — so every visit
  // cost two identical list requests. The debounce now skips its first run and
  // the mount effect owns the initial load.
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    const timer = setTimeout(() => setFilters({ search: searchTerm }), 300);
    return () => clearTimeout(timer);
    // setFilters is a stable store action; searchTerm is the only real input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchTerm]);

  useEffect(() => {
    fetchItems();
  }, [fetchItems]);

  // A stock correction posted by anyone — this tab or another user's — refreshes
  // the list, so an on-hand figure on screen is never one someone has already
  // superseded.
  useEffect(() => onStockUpdated(() => fetchItems()), [fetchItems]);

  // The route is also guarded server-side on every request; this only avoids
  // rendering a screen the user could not populate.
  // Anyone the route admits (View Inventory) opens it, Sales included; see
  // canOpenInventoryMaster. What they can do here is decided per action below.
  if (user && !canOpenInventoryMaster(user)) return <Unauthorized />;

  const canEdit = canEditPlanning(user);
  // Narrower than canEdit on purpose — an Inventory Manager maintains planning
  // inputs but only an Admin may move a SKU's box. Enforced server-side too.
  const canEditBox = canEditBoxNo(user);
  const canAdjust = canAdjustStock(user);
  // Stock and pricing are two separate writes with two separate permissions,
  // and the row now offers a button for each. They share one dialog (pricing
  // is its second tab), which opens on whichever button was pressed. A role
  // may hold either permission without the other, so the Action column shows
  // for either and renders only the buttons that user may actually use.
  const canPrice = canManagePricing(user);
  const canUpdate = canAdjust || canPrice;
  // Admin only, and narrower than editing on purpose: a SKU code is a
  // business key other records name, so removing one is not maintenance.
  const canDelete = hasPermission(user, PERMISSIONS.DELETE_SKU);
  const canExport = hasPermission(user, PERMISSIONS.EXPORT_INVENTORY);
  const brands = allowedBrands(user);
  const missingInputs = items.filter((i) => !i.hasPlanningInputs).length;

  const handleSave = async (updates) => {
    setSaving(true);
    const res = await savePlanning(selected.skuCode, updates);
    setSaving(false);
    if (res.success) toast.success(`${selected.skuCode} updated.`);
    else toast.error(res.error);
  };

  /**
   * Change the SKU code.
   *
   * The item's IDENTITY changes, so this is not a field save: the panel is
   * keyed on the code, and so is the list row behind it. On success the panel
   * is reopened under the new code and the list refetched, otherwise the screen
   * would keep showing — and saving against — a code that no longer exists.
   */
  const handleRename = async (nextCode) => {
    const from = selected.skuCode;
    setRenamingCode(true);
    try {
      const res = await inventoryApi.renameSkuCode(from, selected.brand, nextCode);
      toast.success(res.message || `${from} is now ${res.to}.`);
      await fetchItems();
      await openItem(res.to, res.brand ?? selected.brand);
    } catch (err) {
      // The refusal explains what holds the code — it is long on purpose and
      // worth reading, so it stays up longer than a normal toast.
      toast.error(err.response?.data?.message || 'The SKU code could not be changed.', { duration: 9000 });
    } finally {
      setRenamingCode(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Inventory Master"
        actions={(
          <div className="flex flex-wrap items-center gap-2">
          {/* One click to the existing Inventory Health screen (bands, coverage
              days, availability, its own filters). This button is now the way
              in: Inventory Health is no longer in the sidebar. */}
          {canOpenInventoryHealth(user) && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(INVENTORY_HEALTH_PATH)}
              title="Open Inventory Health: stock bands, coverage days and availability"
            >
              <Activity size={15} className="mr-2" />Inventory Health Check
            </Button>
          )}
          {canEditPlanning(user) && (
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <PackagePlus size={15} className="mr-2" />Add SKU
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => setLookupOpen(true)}>
            <Upload size={15} className="mr-2" />Import
          </Button>
          {/* Where Export used to sit (it moved to the filter bar, beside what
              it exports). Opens the existing Brands management screen, which
              left the sidebar. */}
          {canOpenBrands(user) && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(BRANDS_PATH)}
              title="Open Brands: add brands and manage which customers see them"
            >
              <Tags size={15} className="mr-2" />Add Brands
            </Button>
          )}
          </div>
        )}
      />

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <Card>
          <CardContent className="p-5 flex items-center gap-4">
            <div className="w-11 h-11 rounded-full bg-slate-100 flex items-center justify-center text-slate-600 shrink-0">
              <Boxes size={22} />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Total SKUs</p>
              <h3 className="text-2xl font-bold text-slate-900">{catalogueTotal.toLocaleString()}</h3>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-5 flex items-center gap-4">
            <div className="w-11 h-11 rounded-full bg-primary-50 flex items-center justify-center text-primary-600 shrink-0">
              <Search size={22} />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Matching Filter</p>
              <h3 className="text-2xl font-bold text-slate-900">{total.toLocaleString()}</h3>
            </div>
          </CardContent>
        </Card>

        {/* The launch worklist: SKUs that cannot be planned until someone fills
            in their lead time or consumption figures. */}
        <Card>
          <CardContent className="p-5 flex items-center gap-4">
            <div className="w-11 h-11 rounded-full bg-warning-50 flex items-center justify-center text-warning-600 shrink-0">
              <AlertCircle size={22} />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">
                Missing Planning Data
              </p>
              <h3 className="text-2xl font-bold text-slate-900">
                {missingInputs}
                <span className="text-sm font-semibold text-slate-400"> / {items.length} shown</span>
              </h3>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="p-4 border-b border-slate-200 bg-slate-50 flex flex-col lg:flex-row justify-between items-center gap-4 rounded-t-xl">
            <div className="relative w-full lg:w-80">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={18} />
              <input
                type="text"
                placeholder="Search by SKU or MSIL code..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-10 pr-4 py-2 border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 text-sm font-medium text-slate-800"
              />
            </div>

            <div className="flex flex-wrap gap-2 w-full lg:w-auto">
              {brands.length > 1 && (
                <select
                  value={filters.brand}
                  onChange={(e) => setFilters({ brand: e.target.value })}
                  className="px-3 py-1.5 border border-slate-300 rounded-md text-sm font-medium text-slate-700 bg-white outline-none focus:ring-1 focus:ring-primary-500 cursor-pointer"
                >
                  <option value="">All Brands</option>
                  {brands.map((b) => <option key={b} value={b}>{b}</option>)}
                </select>
              )}

              <select
                value={filters.status}
                onChange={(e) => setFilters({ status: e.target.value })}
                className="px-3 py-1.5 border border-slate-300 rounded-md text-sm font-medium text-slate-700 bg-white outline-none focus:ring-1 focus:ring-primary-500 cursor-pointer"
              >
                <option value="">All Statuses</option>
                <option value="Active">Active</option>
                <option value="Inactive">Inactive</option>
                <option value="Discontinued">Discontinued</option>
              </select>

              <select
                value={filters.sort}
                onChange={(e) => setFilters({ sort: e.target.value })}
                className="px-3 py-1.5 border border-slate-300 rounded-md text-sm font-medium text-slate-700 bg-white outline-none focus:ring-1 focus:ring-primary-500 cursor-pointer"
              >
                {SORT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>

              {/* Export sits with the filters it exports: the current search,
                  brand and status, or the ticked SKUs. Same component and
                  props it had in the header — only its position changed. */}
              {/* Only for roles the export endpoint serves (Export Inventory);
                  a View Inventory user such as Sales would get a refusal. */}
              {canExport && (
              <ExportButton
                exportType="inventory-master"
                filters={{
                  search: filters.search, brand: filters.brand,
                  status: filters.status,
                }}
                selected={[...picked]}
              />
              )}
            </div>
          </div>

          {error && (
            <div className="px-6 py-3 bg-error-50 border-b border-error-200 text-sm text-error-700 font-medium">
              {error}
            </div>
          )}

          {/* Bulk action bar. Appears only with a selection, and states the count
              plainly so the size of what is about to change is never a surprise. */}
          {canEdit && picked.size > 0 && (
            <div className="flex flex-wrap items-center gap-3 px-6 py-3 bg-primary-50 border-y border-primary-100">
              <Layers size={16} className="text-primary-700 shrink-0" />
              <span className="text-sm font-bold text-primary-900">
                {picked.size.toLocaleString()} SKU{picked.size === 1 ? '' : 's'} selected
              </span>
              <span className="text-[11px] text-primary-700/70">
                {picked.size > items.length
                  ? 'Everything matching the current filter, across all pages.'
                  : 'Selection is by SKU, so it survives sorting and paging.'}
              </span>
              {/* `sm` rather than `xs`: these two commit or discard a change
                  across thousands of rows, so they get a comfortable target
                  rather than the compact sizing used for pagers. */}
              <div className="ml-auto flex items-center gap-2.5">
                <Button size="sm" variant="secondary" onClick={() => setPicked(new Set())}>
                  Clear
                </Button>
                <Button size="sm" onClick={() => setBulkOpen(true)}>
                  Edit selected
                </Button>
              </div>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  {canEdit && (
                    <th className="pl-6 pr-2 py-4 w-10">
                      <input
                        type="checkbox"
                        className="w-4 h-4 accent-primary-600 cursor-pointer"
                        aria-label="Select every SKU matching the current filter"
                        checked={picked.size > 0}
                        ref={(el) => { if (el) el.indeterminate = picked.size > 0 && !allOnPagePicked; }}
                        disabled={selectingAll}
                        onChange={toggleAllMatching}
                      />
                    </th>
                  )}
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs">SKU</th>
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs">MSIL</th>
                  {/* Sits beside the two codes deliberately: SKU, MSIL and box
                      number are read together when picking against a PO. */}
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs">Box No</th>
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs">Brand / Category</th>
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs text-right">On Hand</th>
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs text-right">Reserved</th>
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs text-right">Available</th>
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs text-center">Planning</th>
                  <th className="px-6 py-4 font-bold text-slate-600 uppercase text-xs">Status</th>
                  {/* px-4, not px-6, and w-px so the column shrinks to the
                      stack inside it — together that is what keeps the extra
                      column off a horizontal scrollbar. */}
                  {canUpdate && (
                    <th className="px-4 py-4 w-px font-bold text-slate-600 uppercase text-xs whitespace-nowrap">
                      Action
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtering && (
                  <TableSkeleton
                    rows={items.length || 10}
                    columns={9 + (canEdit ? 1 : 0) + (canUpdate ? 1 : 0)}
                  />
                )}

                {!filtering && items.map((item) => (
                  <tr
                    key={item.id}
                    onClick={() => openItem(item.skuCode, item.brand)}
                    className={`transition-colors cursor-pointer ${
                      picked.has(item.skuCode) ? 'bg-primary-50/60' : 'hover:bg-slate-50'
                    }`}
                  >
                    {canEdit && (
                      <td className="pl-6 pr-2 py-4" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${item.skuCode}`}
                          className="w-4 h-4 accent-primary-600 cursor-pointer"
                          checked={picked.has(item.skuCode)}
                          onChange={() => togglePick(item.skuCode)}
                        />
                      </td>
                    )}
                    <td className="px-6 py-4 font-bold text-slate-900">
                      {item.skuCode}
                      {item.description && (
                        <span className="block text-[11px] font-medium text-slate-400 truncate max-w-56">
                          {item.description}
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4 font-semibold text-slate-600">{item.msilCode || '—'}</td>
                    <td className="px-6 py-4">
                      {item.boxNo ? (
                        <span className="font-mono font-bold text-slate-700">{item.boxNo}</span>
                      ) : (
                        <span
                          className="text-slate-400"
                          title="No box number mapped for this SKU yet"
                        >
                          —
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4">
                      <span className="font-bold text-slate-700 text-xs block">{item.brand}</span>
                      <span className="text-[11px] text-slate-500 font-medium">
                        {item.category.join(', ') || '—'}
                      </span>
                    </td>
                    <td className="px-6 py-4 text-right font-semibold text-slate-800 tabular-nums">
                      {item.balances.onHand.toLocaleString()}
                    </td>
                    <td className="px-6 py-4 text-right font-semibold text-slate-500 tabular-nums">
                      {item.balances.reserved.toLocaleString()}
                    </td>
                    <td className="px-6 py-4 text-right font-bold text-primary-700 tabular-nums">
                      {item.balances.available.toLocaleString()}
                    </td>
                    <td className="px-6 py-4 text-center">
                      {item.hasPlanningInputs ? (
                        <span className="inline-flex px-2 py-1 rounded-md text-[11px] font-bold bg-success-50 text-success-700">
                          Ready
                        </span>
                      ) : (
                        <span
                          className="inline-flex px-2 py-1 rounded-md text-[11px] font-bold bg-warning-50 text-warning-700"
                          title="Missing lead time or daily consumption for the current season"
                        >
                          Incomplete
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4">
                      <span className={`inline-flex px-2 py-1 rounded-md text-[11px] font-bold ${STATUS_STYLES[item.status] || STATUS_STYLES.Inactive}`}>
                        {item.status}
                      </span>
                    </td>
                    {/* stopPropagation, or the row's own click opens the detail
                        panel behind the dialog. py-2 rather than the px-6 py-4
                        of its neighbours: the stack is two lines tall, and the
                        row's height is set by the SKU cell beside it. */}
                    {canUpdate && (
                      <td className="px-4 py-2 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        {/* One button per write, each gated by its own
                            permission: Adjust Stock posts to the ledger,
                            Manage Pricing changes the price tiers. A role may
                            hold either without the other, so a user sees one,
                            both, or (canUpdate false) no column at all.

                            items-stretch, so the two come out the same width
                            whatever their labels say and their icons line up
                            down the column. With one button it collapses to
                            that button's own width — no reserved gap. */}
                        <div className="flex flex-col items-stretch gap-1">
                          {canAdjust && (
                            <RowAction
                              icon={PackagePlus}
                              label="Update Stock"
                              title={`Correct the on-hand quantity for ${item.skuCode}`}
                              onClick={() => setAdjusting({
                                skuCode: item.skuCode, brand: item.brand, tab: 'stock',
                              })}
                            />
                          )}
                          {canPrice && (
                            <RowAction
                              icon={IndianRupee}
                              label="Update Pricing"
                              title={`Edit the price tiers for ${item.skuCode}`}
                              onClick={() => setAdjusting({
                                skuCode: item.skuCode, brand: item.brand, tab: 'pricing',
                              })}
                            />
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}

                {!filtering && items.length === 0 && (
                  <tr>
                    <td
                      colSpan={9 + (canEdit ? 1 : 0) + (canUpdate ? 1 : 0)}
                      className="px-6 py-12 text-center text-slate-500 font-medium"
                    >
                      No products match these filters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {total > 0 && (
            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50/60 rounded-b-xl">
              <Pagination
                page={filters.page}
                pageSize={filters.limit}
                totalItems={total}
                onPageChange={(page) => setFilters({ page })}
              />
            </div>
          )}
        </CardContent>
      </Card>

      {/* The drawer opens on the loading state too, not just once the response
          lands — otherwise a row click produced no feedback at all until the
          request returned. */}
      <AnimatePresence>
        {(selected || detailLoading) && (
          <>
            <motion.div
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              onClick={closeItem}
              className="fixed inset-0 bg-slate-900/30 backdrop-blur-sm z-40"
            />
            {selected ? (
              <DetailPanel
                item={selected}
                onClose={closeItem}
                canEdit={canEdit}
                canEditBox={canEditBox}
                canDelete={canDelete}
                onDelete={(item) => setDeleting({ skuCode: item.skuCode, brand: item.brand })}
                onRename={handleRename}
                renamingSaving={renamingCode}
                onSave={handleSave}
                saving={saving}
              />
            ) : (
              <motion.aside
                initial={{ x: '100%' }}
                animate={{ x: 0 }}
                exit={{ x: '100%' }}
                transition={{ type: 'spring', stiffness: 320, damping: 34 }}
                className="fixed right-0 top-0 h-full w-full max-w-xl bg-white border-l border-slate-200 shadow-enterprise-lg z-50 flex items-center justify-center"
              >
                <div className="flex flex-col items-center gap-3 text-slate-400">
                  <Loader2 className="animate-spin" size={28} />
                  <p className="text-sm font-semibold">Loading product…</p>
                </div>
              </motion.aside>
            )}
          </>
        )}
      </AnimatePresence>

      <BulkPlanningEditor
        open={bulkOpen}
        skuCodes={[...picked]}
        onClose={() => setBulkOpen(false)}
        // The list is refetched but the SELECTION IS KEPT, so a partial result
        // can be inspected against the rows it applied to. Clearing here would
        // throw away the context the warning panel is describing.
        onDone={() => fetchItems()}
      />

      {addOpen && (
        <AddSkuModal
          brands={brands}
          canSetBoxNo={canEditBox}
          onClose={() => setAddOpen(false)}
          // Straight into the panel: the point of adding a SKU is usually to
          // finish describing it, and a toast that vanishes is not a next step.
          onCreated={(item) => { fetchItems(); openItem(item.skuCode, item.brand); }}
        />
      )}

      {deleting && (
        <DeleteSkuModal
          skuCode={deleting.skuCode}
          brand={deleting.brand}
          onClose={() => setDeleting(null)}
          onDeleted={() => { setDeleting(null); closeItem(); fetchItems(); }}
        />
      )}

      <SkuLookupModal
        open={lookupOpen}
        onClose={() => setLookupOpen(false)}
        intro={
          'Upload a file of SKU codes to see what is in stock for each. Nothing is changed — '
          + 'this only reads. Use Inventory Import to create SKUs or add stock.'
        }
        lookup={async (codes) => {
          const res = await inventoryApi.lookupSkus(codes);
          // The band is a planning classification; turn it into the label the
          // rest of the IMS screens use before it reaches the shared table.
          return {
            ...res,
            data: res.data.map((r) => ({ ...r, statusLabel: r.band ? bandLabel(r.band) : r.status })),
          };
        }}
        columns={[
          { key: 'onHand', label: 'On Hand', align: 'right', render: (r) => r.onHand.toLocaleString() },
          { key: 'reserved', label: 'Reserved', align: 'right', className: 'text-slate-500', render: (r) => r.reserved.toLocaleString() },
          { key: 'available', label: 'Available', align: 'right', className: 'font-bold text-primary-700', render: (r) => r.available.toLocaleString() },
        ]}
      />

      <UpdateStockModal
        open={Boolean(adjusting)}
        skuCode={adjusting?.skuCode}
        brand={adjusting?.brand}
        onClose={() => setAdjusting(null)}
        onDone={() => fetchItems()}
        canAdjust={canAdjust}
        canPrice={canPrice}
        initialTab={adjusting?.tab || 'stock'}
      />
    </div>
  );
};

export default InventoryMaster;
