import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Download, Eye, Loader2 } from "lucide-react";
import toast from "react-hot-toast";
import { SearchInput } from "../../components/ui/SearchInput";
import { TableSkeleton } from "../../components/ui/TableSkeleton";
import { salesApi } from "../../services/sales";
import { salesBookingPath } from "../../routes/recordPaths";
import { BOOKING_LIFECYCLE, stageLabel } from "../../constants/bookingLifecycle";

/**
 * TATA DISPATCHES — the Sales Desk's view of every partial-dispatch booking and
 * its picklists, so the desk can see what is overdue, what is due and what is
 * still unscheduled without opening each booking.
 *
 * Read-only and derived on the server (GET /sales/tata-dispatches → backend
 * modules/sales/tataDispatches.service.js), from the same per-line arithmetic
 * the booking drawer and the completion rule use. Every action — generate,
 * edit, move, cancel — stays in the booking itself, one click away.
 */

const STATES = [
  { key: "open", label: "Open" },
  { key: "completed", label: "Completed" },
  { key: "all", label: "All" },
];

const fmtDate = (d) => (d
  ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })
  : "—");

const STATE_TONE = {
  "Awaiting PO": "bg-slate-100 text-slate-600 border-slate-200",
  "In progress": "bg-primary-50 text-primary-700 border-primary-200",
  Dispatched: "bg-emerald-50 text-emerald-700 border-emerald-200",
  Delivered: "bg-emerald-50 text-emerald-800 border-emerald-200",
  Cancelled: "bg-red-50 text-red-700 border-red-200",
};

const Pill = ({ tone, children, title }) => (
  <span title={title} className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-bold whitespace-nowrap ${tone}`}>
    {children}
  </span>
);

const OverduePill = () => (
  <Pill tone="bg-red-50 text-red-700 border-red-200">
    <AlertTriangle size={10} aria-hidden="true" /> Overdue
  </Pill>
);

const th = "px-4 py-2.5 border-b border-slate-200";
const td = "px-4 py-3";

export const TataDispatchesPanel = () => {
  const navigate = useNavigate();
  const [view, setView] = useState("bookings");
  const [state, setState] = useState("open");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [overdue, setOverdue] = useState(false);
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // The search box runs ahead of the request by a moment, like the desk's own.
  useEffect(() => {
    const t = setTimeout(() => setTerm(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    salesApi.getTataDispatches({ state, status, from, to, overdue, search: term }, { signal: controller.signal })
      .then((res) => { setData(res); setError(null); })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err.response?.data?.message || err.message || "Could not load Tata dispatches.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [state, status, from, to, overdue, term]);

  const meta = data?.meta || {};
  const bookings = useMemo(() => data?.bookings || [], [data]);
  const picklists = useMemo(() => data?.picklists || [], [data]);
  const open = (orderId) => navigate(salesBookingPath(orderId));
  const filtered = Boolean(status || from || to || overdue || term);

  const exportRows = async () => {
    const { exportToExcel } = await import("../../utils/exportUtils");
    const ok = view === "bookings"
      ? exportToExcel(bookings.map((b, i) => ({
        sr: i + 1,
        orderId: b.orderId,
        customer: b.customerName || b.company || "-",
        poNumber: b.poNumber || "-",
        dispatchState: b.dispatchState,
        booked: b.totals?.bookedQty ?? 0,
        dispatched: b.totals?.dispatchedQty ?? 0,
        onPicklist: b.totals?.onPicklistQty ?? 0,
        unallocated: b.totals?.unallocatedQty ?? 0,
        pendingIndent: b.totals?.pendingIndentQty ?? 0,
        openPicklists: b.openPicklists,
        overdue: b.overduePicklists,
        nextDispatch: b.nextDispatchDate ? fmtDate(b.nextDispatchDate) : "-",
      })), [
        { key: "sr", label: "S.No" },
        { key: "orderId", label: "Booking ID" },
        { key: "customer", label: "Customer" },
        { key: "poNumber", label: "PO Number" },
        { key: "dispatchState", label: "Dispatch State" },
        { key: "booked", label: "Booked" },
        { key: "dispatched", label: "Dispatched" },
        { key: "onPicklist", label: "On Picklists" },
        { key: "unallocated", label: "Unallocated" },
        { key: "pendingIndent", label: "Pending Indent" },
        { key: "openPicklists", label: "Open Picklists" },
        { key: "overdue", label: "Overdue Picklists" },
        { key: "nextDispatch", label: "Next Dispatch" },
      ], `TataDispatches_bookings_${state}`)
      : exportToExcel(picklists.map((p, i) => ({
        sr: i + 1,
        dispatchOn: fmtDate(p.requestedDispatchDate),
        picklist: p.label,
        reference: p.reference || "-",
        createdBy: p.createdByName || "-",
        orderId: p.orderId,
        customer: p.customerName || p.company || "-",
        poNumber: p.poNumber || "-",
        skus: p.skus.map((s) => `${s.skuCode} x${s.quantity}`).join(", "),
        quantity: p.quantity,
        status: p.status === "mixed" ? "Mixed" : stageLabel(p.status),
        overdue: p.overdue ? "Yes" : "",
        remarks: p.remarks || "",
      })), [
        { key: "sr", label: "S.No" },
        { key: "dispatchOn", label: "Dispatch On" },
        { key: "picklist", label: "Picklist" },
        { key: "reference", label: "Picklist Ref." },
        { key: "orderId", label: "Booking ID" },
        { key: "customer", label: "Customer" },
        { key: "poNumber", label: "PO Number" },
        { key: "skus", label: "SKUs" },
        { key: "quantity", label: "Qty" },
        { key: "status", label: "Status" },
        { key: "overdue", label: "Overdue" },
        { key: "remarks", label: "Remarks" },
        { key: "createdBy", label: "Created By" },
      ], `TataDispatches_picklists_${state}`);
    if (ok) toast.success("Exported.");
  };

  const select = "text-xs font-semibold border border-slate-300 rounded-lg px-2 py-1.5 bg-white outline-none focus:border-primary-500";
  const segBtn = (active) => `px-3 py-1.5 text-xs font-bold rounded-md transition-colors ${
    active ? "bg-white text-primary-700 shadow-sm" : "text-slate-500 hover:text-slate-700"
  }`;
  const rowsShown = view === "bookings" ? bookings.length : picklists.length;

  return (
    <div className="flex flex-col gap-4" data-testid="tata-dispatches">
      {/* Filters */}
      <div className="flex flex-col gap-3 bg-white p-4 border border-slate-200 rounded-xl shadow-sm">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg" role="group" aria-label="Show">
            <button type="button" className={segBtn(view === "bookings")} onClick={() => setView("bookings")}>Bookings</button>
            <button type="button" className={segBtn(view === "picklists")} onClick={() => setView("picklists")}>Picklists</button>
          </div>
          <label className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-500 uppercase tracking-wide">
            Booking
            <select aria-label="Booking state" className={select} value={state} onChange={(e) => setState(e.target.value)}>
              {STATES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
          </label>
          <label className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-500 uppercase tracking-wide">
            Picklist
            <select aria-label="Picklist status" className={select} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Any status</option>
              <option value="open">Not yet dispatched</option>
              {BOOKING_LIFECYCLE.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              <option value="Cancelled">Cancelled</option>
            </select>
          </label>
          <label className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-500 uppercase tracking-wide">
            Dispatch from
            <input type="date" aria-label="Dispatch from" className={select} value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-500 uppercase tracking-wide">
            to
            <input type="date" aria-label="Dispatch to" className={select} value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600">
            <input type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} />
            Overdue only
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SearchInput
            className="flex-1 min-w-64 max-w-md"
            value={search}
            onChange={setSearch}
            placeholder="Search booking, PO, SKU, customer…"
            label="Search Tata dispatches"
            busy={loading && Boolean(data)}
            busyLabel="Refreshing"
          />
          {/* The position at a glance — figures for the picklists listed. */}
          <div className="flex flex-wrap items-center gap-2 text-xs" role="status">
            <button
              type="button"
              onClick={() => setOverdue((v) => !v)}
              className={`px-2 py-1 rounded-md border font-bold ${meta.overdue > 0 ? "bg-red-50 border-red-200 text-red-700" : "bg-slate-50 border-slate-200 text-slate-500"}`}
              title="Picklists whose requested dispatch date has passed — click to show only these"
            >
              {meta.overdue ?? 0} overdue
            </button>
            <span className="px-2 py-1 rounded-md border bg-amber-50 border-amber-200 text-amber-800 font-bold">{meta.dueToday ?? 0} due today</span>
            <span className="px-2 py-1 rounded-md border bg-slate-50 border-slate-200 text-slate-600 font-bold">{meta.dueThisWeek ?? 0} due in 7 days</span>
            <span className="px-2 py-1 rounded-md border bg-slate-50 border-slate-200 text-slate-600 font-bold" title="Reserved for these bookings and on no picklist yet">
              {meta.unallocatedQty ?? 0} units unscheduled
            </span>
            <button
              type="button"
              onClick={exportRows}
              disabled={loading || rowsShown === 0}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 bg-white border border-slate-200 px-3 py-1 rounded-lg hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
              title="Download what is shown, as Excel"
            >
              {loading && data ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Excel
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="bg-error-50 border border-error-200 text-error-600 rounded-xl px-4 py-3 text-sm font-semibold">{error}</div>
      )}

      <div className="overflow-auto w-full border border-slate-200 rounded-xl bg-white shadow-sm max-h-[600px]">
        {view === "bookings" ? (
          <table className="w-full text-left border-collapse whitespace-nowrap">
            <thead className="sticky top-0 bg-slate-50 z-10 shadow-sm">
              <tr className="text-xs text-slate-500 font-bold uppercase select-none">
                <th className={th}>Booking ID</th>
                <th className={th}>Customer</th>
                <th className={th}>PO Number</th>
                <th className={th}>Dispatch</th>
                <th className={`${th} text-center`}>Booked</th>
                <th className={`${th} text-center`}>Dispatched</th>
                <th className={`${th} text-center`} title="On a picklist, not yet dispatched">On picklists</th>
                <th className={`${th} text-center`} title="Reserved and on no picklist yet">Unallocated</th>
                <th className={`${th} text-center`}>Pending indent</th>
                <th className={`${th} text-center`}>Open picklists</th>
                <th className={th}>Next dispatch</th>
                <th className={`${th} text-center`}>Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {loading && !data ? (
                <TableSkeleton rows={6} columns={12} cellClass="px-4 py-3" />
              ) : bookings.length ? bookings.map((b) => (
                <tr key={b.orderId} onClick={() => open(b.orderId)} className="hover:bg-slate-50 cursor-pointer">
                  <td className={`${td} font-bold text-slate-800`}>{b.orderId}</td>
                  <td className={`${td} text-slate-700 truncate max-w-[220px]`} title={b.company || undefined}>
                    {b.customerName || b.company || <span className="text-slate-400">—</span>}
                  </td>
                  <td className={`${td} text-slate-600`}>{b.poNumber || "—"}</td>
                  <td className={td}><Pill tone={STATE_TONE[b.dispatchState] || STATE_TONE["In progress"]}>{b.dispatchState}</Pill></td>
                  <td className={`${td} text-center font-bold text-slate-800 tabular-nums`}>{b.totals?.bookedQty ?? 0}</td>
                  <td className={`${td} text-center font-semibold text-emerald-700 tabular-nums`}>{b.totals?.dispatchedQty ?? 0}</td>
                  <td className={`${td} text-center font-semibold text-primary-700 tabular-nums`}>{b.totals?.onPicklistQty ?? 0}</td>
                  <td className={`${td} text-center font-semibold text-slate-700 tabular-nums`}>{b.totals?.unallocatedQty ?? 0}</td>
                  <td className={`${td} text-center font-semibold text-amber-700 tabular-nums`}>{b.totals?.pendingIndentQty ?? 0}</td>
                  <td className={`${td} text-center font-semibold text-slate-700 tabular-nums`}>{b.openPicklists}</td>
                  <td className={td}>
                    <span className="inline-flex items-center gap-2">
                      {fmtDate(b.nextDispatchDate)}
                      {b.overduePicklists > 0 && <OverduePill />}
                    </span>
                  </td>
                  <td className={`${td} text-center`}>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); open(b.orderId); }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-primary-600 hover:bg-primary-50"
                      aria-label={`Open ${b.orderId}`}
                      title={`Open ${b.orderId}`}
                    >
                      <Eye size={18} aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              )) : (
                <tr>
                  <td colSpan={12} className="px-5 py-10 text-center text-slate-400">
                    {filtered ? "No Tata bookings match these filters." : "No Tata bookings in this view."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        ) : (
          <table className="w-full text-left border-collapse whitespace-nowrap">
            <thead className="sticky top-0 bg-slate-50 z-10 shadow-sm">
              <tr className="text-xs text-slate-500 font-bold uppercase select-none">
                <th className={th}>Dispatch on</th>
                <th className={th}>Picklist</th>
                <th className={th}>Booking ID</th>
                <th className={th}>Customer</th>
                <th className={th}>PO Number</th>
                <th className={th}>SKUs</th>
                <th className={`${th} text-center`}>Qty</th>
                <th className={th}>Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {loading && !data ? (
                <TableSkeleton rows={6} columns={8} cellClass="px-4 py-3" />
              ) : picklists.length ? picklists.map((p) => (
                <tr key={`${p.orderId}:${p.at}`} onClick={() => open(p.orderId)} className="hover:bg-slate-50 cursor-pointer">
                  <td className={td}>
                    <span className="inline-flex items-center gap-2">
                      <span className={p.overdue ? "font-bold text-red-700" : "text-slate-700"}>{fmtDate(p.requestedDispatchDate)}</span>
                      {p.overdue && <OverduePill />}
                    </span>
                  </td>
                  <td className={`${td} font-semibold text-slate-800`} title={p.remarks || undefined}>
                    {p.label}
                    {p.reference && <div className="font-mono text-[11px] font-normal text-slate-500">{p.reference}</div>}
                  </td>
                  <td className={`${td} font-bold text-slate-800`}>{p.orderId}</td>
                  <td className={`${td} text-slate-700 truncate max-w-[200px]`}>{p.customerName || p.company || "—"}</td>
                  <td className={`${td} text-slate-600`}>{p.poNumber || "—"}</td>
                  <td className={`${td} text-slate-600 font-mono text-xs truncate max-w-[260px]`}
                    title={p.skus.map((s) => `${s.skuCode} x${s.quantity}`).join(", ")}>
                    {p.skus.map((s) => `${s.skuCode} x${s.quantity}`).join(", ") || "—"}
                  </td>
                  <td className={`${td} text-center font-bold text-slate-800 tabular-nums`}>{p.quantity}</td>
                  <td className={`${td} text-xs font-semibold ${p.status === "Cancelled" ? "text-red-600" : "text-slate-700"}`}>
                    {p.status === "mixed" ? "Mixed" : stageLabel(p.status)}
                  </td>
                </tr>
              )) : (
                <tr>
                  <td colSpan={8} className="px-5 py-10 text-center text-slate-400">
                    {filtered ? "No picklists match these filters." : "No partial picklists in this view."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

export default TataDispatchesPanel;
