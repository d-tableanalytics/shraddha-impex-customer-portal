import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Shield, Eye, Check, ChevronDown, Plus, Filter, Trash2 } from "lucide-react";
import { SYSTEM_ROLE_NAMES } from "../../../../utils/permissions";
import "./access.css";

/**
 * Small building blocks shared by the User Permissions page and Internal User
 * Management. Identical in both repositories.
 */

/**
 * A role an admin may delete: one they created, not a built-in. The server
 * enforces the same rule (and also refuses a role that accounts still hold).
 */
export const isDeletableRole = (role) =>
  Boolean(role?.name) && !role.isSystem && !SYSTEM_ROLE_NAMES.includes(role.name);

export const displayName = (u) => u?.user || u?.customerName || u?.company || u?.email || "Unnamed";

const AVATAR_TONES = [
  "bg-blue-100 text-blue-700",
  "bg-emerald-100 text-emerald-700",
  "bg-violet-100 text-violet-700",
  "bg-amber-100 text-amber-700",
  "bg-rose-100 text-rose-700",
  "bg-cyan-100 text-cyan-700",
];

export function Avatar({ name = "", size = 40, rounded = "rounded-full" }) {
  const text = String(name).trim();
  const words = text.split(/\s+/).filter(Boolean);
  const initials = (words.length > 1 ? words.slice(0, 2).map((w) => w[0]).join("") : (words[0] || "").slice(0, 2)).toUpperCase() || "?";
  const seed = [...text].reduce((n, c) => n + c.charCodeAt(0), 0);
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.34) }}
      className={`shrink-0 inline-flex items-center justify-center font-bold ${rounded} ${AVATAR_TONES[seed % AVATAR_TONES.length]}`}
    >
      {initials}
    </span>
  );
}

export const RoleBadge = ({ role, label }) => (
  <span className="ua-role" title={`Role: ${label || role || "—"}`}>
    <Shield /> {label || role || "—"}
  </span>
);

export const StatusChip = ({ status }) => {
  const s = status || "Active";
  const tone = s === "Active" ? "ua-status-active" : s === "Suspended" ? "ua-status-suspended" : "ua-status-inactive";
  return <span className={`ua-status ${tone}`}>{s}</span>;
};

export const ViewPermissionsButton = ({ onClick, name }) => (
  <button type="button" className="ua-perm-btn" onClick={onClick} title={`View ${name}'s permissions`} aria-label={`View ${name}'s permissions`}>
    <Eye /> View
  </button>
);

export const TitleTile = ({ icon: Icon }) => (
  <span className="ua-title-tile" aria-hidden="true"><Icon size={20} /></span>
);

/** The amber "No access" pill. */
export const NoAccessPill = ({ text = "No access" }) => (
  <span className="shrink-0 text-[11px] font-medium text-amber-700 bg-amber-50 rounded-full px-2 py-0.5">{text}</span>
);

/**
 * A full-screen-on-phone dialog with its own header, for the permission editor
 * and the read-only view (the app's Modal has a fixed title bar).
 */
export function AccessDialog({ open, onClose, label, maxWidth = "max-w-6xl", fullHeight = true, children }) {
  const panelRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e) => { if (e.key === "Escape") onClose?.(); };
    document.addEventListener("keydown", onKey);
    panelRef.current?.focus();
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);
  if (!open) return null;
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-6 bg-slate-900/40 backdrop-blur-sm"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={`bg-white sm:rounded-xl shadow-2xl w-full ${maxWidth} h-[100dvh] ${fullHeight ? "sm:h-[90vh]" : "sm:h-auto sm:max-h-[88vh]"} flex flex-col overflow-hidden outline-none`}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

/**
 * Position a floating panel under (or above) its button, inside the window.
 */
const placePanel = (btn, panel, maxH) => {
  const r = btn.getBoundingClientRect();
  const w = Math.max(r.width, 190);
  panel.style.minWidth = `${w}px`;
  panel.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  const below = window.innerHeight - r.bottom - 12;
  const h = Math.min(panel.scrollHeight, maxH);
  if (below >= h || below >= r.top) {
    panel.style.top = `${r.bottom + 6}px`;
    panel.style.maxHeight = `${Math.min(maxH, below)}px`;
  } else {
    panel.style.top = `${Math.max(8, r.top - 6 - h)}px`;
    panel.style.maxHeight = `${Math.min(maxH, r.top - 14)}px`;
  }
};

/** Open/close + outside-click + Escape + scroll/resize handling for a floating panel. */
function useFloating(maxH) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const panelRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const panel = panelRef.current;
    const btn = btnRef.current;
    if (panel && btn) {
      placePanel(btn, panel, maxH);
      const on = panel.querySelector(".on");
      (on || panel.querySelector("[data-opt]"))?.focus({ preventScroll: true });
      if (on) panel.scrollTop = Math.max(0, on.offsetTop - panel.clientHeight / 2);
    }
    const onDown = (e) => {
      if (panelRef.current?.contains(e.target) || btnRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); setOpen(false); btnRef.current?.focus(); }
    };
    const onScroll = (e) => { if (!panelRef.current?.contains(e.target)) setOpen(false); };
    const onResize = () => setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, maxH]);
  const onPanelKey = (e) => {
    const items = [...(panelRef.current?.querySelectorAll("[data-opt]") || [])];
    const at = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); items[Math.min(at + 1, items.length - 1)]?.focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); items[Math.max(at - 1, 0)]?.focus(); }
  };
  return { open, setOpen, btnRef, panelRef, onPanelKey };
}

/**
 * The role filter above the users table: a small dropdown listing every role
 * with how many users hold it. `options` = [{ value, label, count }], the first
 * being "All roles".
 */
export function RoleFilter({ value, options, onChange, header = "Filter by role" }) {
  const { open, setOpen, btnRef, panelRef, onPanelKey } = useFloating(264);
  const current = options.find((o) => o.value === value) || options[0];
  const choose = (v) => { setOpen(false); btnRef.current?.focus(); if (v !== value) onChange(v); };
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={header}
        className={`ua-dd-btn${open ? " open" : ""}`}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setOpen(true); } }}
      >
        <Filter size={16} className="shrink-0 text-primary-600" />
        <span className="flex-1 min-w-0 truncate text-sm">
          {current?.label}
          <span className="ua-dd-count">{current?.count ?? 0}</span>
        </span>
        <ChevronDown size={16} className={`shrink-0 text-slate-400 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && createPortal(
        <div ref={panelRef} role="listbox" aria-label={header} className="ua-dd-panel ua-scroll" style={{ minWidth: 230 }} onKeyDown={onPanelKey}>
          <div className="ua-dd-head">{header}</div>
          {options.map((o, i) => {
            const on = o.value === value;
            return (
              <div key={o.value}>
                <button type="button" role="option" aria-selected={on} data-opt className={`ua-dd-opt${on ? " on" : ""}`} onClick={() => choose(o.value)}>
                  <span className="ua-dd-ico">{i === 0 ? <UsersIcon /> : <Shield size={13} />}</span>
                  <span className="flex-1 truncate">{o.label}</span>
                  <span className="ua-dd-count">{o.count}</span>
                  <span className="w-4 inline-flex text-primary-600">{on ? <Check size={16} /> : null}</span>
                </button>
                {i === 0 && options.length > 1 && <div className="ua-dd-sep" />}
              </div>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}

const UsersIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
);

/**
 * A role picker: the app's options in a clean list, with "+ Add new role" at
 * the bottom when `onAddRole` is given. `options` = [{ value, label, deletable? }].
 * `onAddRole(name)` resolves to the new option's value, or null on failure.
 * `onDeleteRole(value)` (optional) puts a bin on every `deletable` option; it
 * asks inline first and resolves to true once the role is gone.
 */
export function RoleSelect({ value, options, onChange, onAddRole, onDeleteRole, disabled, title, ariaLabel = "Role" }) {
  const { open, setOpen, btnRef, panelRef, onPanelKey } = useFloating(288);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const current = options.find((o) => o.value === value);
  useEffect(() => { if (!open) { setAdding(false); setName(""); setMsg(""); setConfirming(null); } }, [open]);

  const confirmDelete = async (e, v) => {
    e.stopPropagation();
    setDeleting(true);
    const ok = await onDeleteRole(v);
    setDeleting(false);
    if (ok) setConfirming(null);
  };

  const choose = (v) => { setOpen(false); btnRef.current?.focus(); onChange(v); };
  const submitAdd = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const clean = name.trim().replace(/\s+/g, " ");
    if (!clean) { setMsg("Type a name first."); return; }
    const existing = options.find((o) => String(o.label).toLowerCase() === clean.toLowerCase() || String(o.value).toLowerCase() === clean.toLowerCase());
    if (existing) { choose(existing.value); return; }
    setBusy(true);
    const v = await onAddRole(clean);
    setBusy(false);
    if (v) choose(v);
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        disabled={disabled}
        title={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        className={`ua-dd-btn${open ? " open" : ""}`}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setOpen(true); } }}
      >
        <span className={`flex-1 min-w-0 truncate text-sm ${current ? "" : "text-slate-400"}`}>{current?.label ?? "Choose a role..."}</span>
        <ChevronDown size={16} className={`shrink-0 text-slate-400 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && createPortal(
        <div ref={panelRef} role="listbox" aria-label={ariaLabel} className="ua-dd-panel plain ua-scroll" onKeyDown={onPanelKey}>
          {options.map((o) => {
            const on = o.value === value;
            if (confirming === o.value) {
              return (
                <div key={o.value} className="ua-dd-confirm" role="alertdialog" aria-label={`Delete role ${o.label}?`}>
                  <span className="flex-1 min-w-0 truncate">Delete <b>{o.label}</b>?</span>
                  <button type="button" className="ua-dd-confirm-no" onClick={(e) => { e.stopPropagation(); setConfirming(null); }}>Cancel</button>
                  <button type="button" autoFocus disabled={deleting} className="ua-dd-confirm-yes" onClick={(e) => confirmDelete(e, o.value)}>
                    {deleting ? "..." : "Delete"}
                  </button>
                </div>
              );
            }
            return (
              <div key={o.value} className="ua-dd-row">
                <button type="button" role="option" aria-selected={on} data-opt className={`ua-dd-opt${on ? " on" : ""}`} onClick={() => choose(o.value)}>
                  <span className="truncate">{o.label}</span>
                  {on && <Check size={16} />}
                </button>
                {onDeleteRole && o.deletable && (
                  <button
                    type="button"
                    className="ua-dd-del"
                    title={`Delete role "${o.label}"`}
                    aria-label={`Delete role ${o.label}`}
                    onClick={(e) => { e.stopPropagation(); setAdding(false); setConfirming(o.value); }}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
              </div>
            );
          })}
          {onAddRole && (
            <div className="ua-dd-add">
              {!adding ? (
                <button type="button" className="ua-dd-opt !justify-start text-primary-700 font-semibold" onClick={(e) => { e.stopPropagation(); setAdding(true); }}>
                  <Plus size={16} /> <span className="flex-1">Add new role</span>
                </button>
              ) : (
                <form onSubmit={submitAdd} className="flex items-center gap-1.5 p-1">
                  <input
                    autoFocus
                    type="text"
                    maxLength={60}
                    value={name}
                    onChange={(e) => { setName(e.target.value); setMsg(""); }}
                    onKeyDown={(e) => e.stopPropagation()}
                    placeholder="New role name"
                    aria-label="New role name"
                    className="flex-1 min-w-0 px-2.5 py-1.5 text-[13px] border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 bg-white text-slate-800"
                  />
                  <button type="submit" disabled={busy} className="shrink-0 px-3 py-1.5 rounded-lg bg-primary-600 hover:bg-primary-700 text-white text-[13px] font-semibold disabled:opacity-50">
                    {busy ? "..." : "Add"}
                  </button>
                </form>
              )}
              {msg && <p className="px-2 pb-1 text-[11.5px] text-red-600">{msg}</p>}
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

export default { displayName, Avatar, RoleBadge, StatusChip, ViewPermissionsButton, TitleTile, NoAccessPill, AccessDialog, RoleFilter, RoleSelect };
