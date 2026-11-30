import { useEffect, useMemo, useRef, useState } from "react";
import { Briefcase, Store, LayoutGrid, ChevronRight, ChevronLeft, Copy, X, Mail, Save, Loader2, ShieldCheck, Check, Minus } from "lucide-react";
import toast from "react-hot-toast";

import { useAdminStore } from "../../../../store/adminStore";
import { useUserStore } from "../../../../store/userStore";
import { ACTION_LABELS } from "../../../../utils/grants";
import {
  PORTALS, sectionsFor, sameMap, setCell, toggle, isFullAccessRole,
  isCustomerOnlyUser, userAccessMap, userOwnCellState, userGrantsToSave,
} from "./accessMatrix";
import { Avatar, RoleBadge, StatusChip, displayName } from "./accessUi";

/**
 * One account's OWN permissions, for both panels - the right-hand side of the
 * User Permissions page and the Access popup on Internal User Management.
 * Identical in both repositories.
 *
 * Tick a box to give access, untick to take it away. Saving stores exactly
 * what is ticked as the account's permissions (PUT /users/:id/permissions);
 * from then on the role is only a job title. A full-access role (Super Admin,
 * Admin) always has everything and is shown locked.
 */

const PANEL_TABS = [
  { key: "all", label: "All panels" },
  { key: PORTALS.EMPLOYEE, label: "Employee Portal" },
  { key: PORTALS.CUSTOMER, label: "Customer Portal" },
];
const SECTION_ICON = { [PORTALS.EMPLOYEE]: Briefcase, [PORTALS.CUSTOMER]: Store, both: LayoutGrid };

function Box({ state, onClick, title, disabled }) {
  const cls = `ua-cb${state.checked ? " on" : ""}${state.locked ? " locked" : ""}${state.changed ? " changed" : ""}`;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state.checked}
      aria-label={title}
      title={state.reason || title}
      disabled={disabled}
      onClick={onClick}
      data-changed={state.changed ? "true" : undefined}
      className={cls}
    >
      {state.checked ? <Check size={12} strokeWidth={3.5} /> : null}
    </button>
  );
}

function GroupBox({ state, onClick, title, disabled }) {
  if (state === "none") return <span className="ua-dash" />;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "all" ? true : state === "some" ? "mixed" : false}
      aria-label={title}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`ua-cb${state === "all" ? " on" : state === "some" ? " some" : ""}`}
    >
      {state === "all" ? <Check size={12} strokeWidth={3.5} /> : state === "some" ? <Minus size={12} strokeWidth={3.5} /> : null}
    </button>
  );
}

export function UserPermissionEditor({
  user, role, registry, users = [], roles = [], readOnly = false,
  inModal = false, onClose, onBack, onDirtyChange, onSaved,
}) {
  const saveUserPermissions = useAdminStore((s) => s.saveUserPermissions);
  const me = useUserStore((s) => s.user);
  const fetchMe = useUserStore((s) => s.fetchUser);

  const rules = useMemo(() => registry?.rules ?? {}, [registry]);
  const fullAccess = isFullAccessRole(role);
  const customerOnly = isCustomerOnlyUser(user, role);
  const saved = useMemo(() => userAccessMap(user, role, rules, registry), [user, role, rules, registry]);

  const [draft, setDraft] = useState(saved);
  const [panel, setPanel] = useState("all");
  const [expanded, setExpanded] = useState(() => new Set((registry?.modules || []).map((m) => m.key)));
  const [saving, setSaving] = useState(false);
  const scrollRef = useRef(null);

  // Re-seed when another account opens or the server sends a newer copy.
  const seedKey = `${user?._id}:${user?.accessMode}:${JSON.stringify(user?.userGrants ?? null)}:${JSON.stringify(user?.userPermissions ?? null)}:${JSON.stringify(user?.extraGrants ?? null)}:${user?.role}:${role?.updatedAt ?? ""}:${!!registry}`;
  useEffect(() => {
    setDraft(saved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedKey]);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [user?._id]);

  const dirty = !sameMap(draft, saved);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  if (!user || !registry) {
    return <div className="flex-1 flex items-center justify-center text-slate-400 text-sm p-10">Select a user</div>;
  }

  const actions = registry.actions || [];
  const locked = readOnly || fullAccess;
  const first = displayName(user).split(" ")[0];
  const sections = sectionsFor(registry, customerOnly ? "all" : panel)
    .map((s) => (customerOnly ? { ...s, modules: s.modules.filter((m) => m.key === "customer_portal") } : s))
    .filter((s) => s.modules.length > 0);
  const moduleKeys = sections.flatMap((s) => s.modules.map((m) => m.key));
  const allOpen = moduleKeys.length > 0 && moduleKeys.every((k) => expanded.has(k));

  const stateOf = (moduleKey, subKey, action) =>
    userOwnCellState({ fullAccess, customerOnly, draft, saved, rules, moduleKey, subKey, action });

  const editableCells = (mods, onlyAction = null) => mods.flatMap((mod) => mod.submodules.flatMap((sub) =>
    sub.actions.filter((a) => (!onlyAction || a === onlyAction) && !stateOf(mod.key, sub.key, a).locked)
      .map((a) => [mod.key, sub.key, a])));

  const setMany = (cells, on) => setDraft((prev) => cells.reduce((d, [m, s, a]) => setCell(d, rules, m, s, a, on), prev));

  const moduleState = (mod, action) => {
    const subs = mod.submodules.filter((s) => s.actions.includes(action));
    if (!subs.length) return "none";
    const on = subs.filter((s) => stateOf(mod.key, s.key, action).checked).length;
    return on === 0 ? "off" : on === subs.length ? "all" : "some";
  };
  const toggleModuleAction = (mod, action) => {
    const cells = editableCells([mod], action);
    if (!cells.length) return;
    setMany(cells, !cells.every(([m, s, a]) => stateOf(m, s, a).checked));
  };
  const visibleMods = sections.flatMap((s) => s.modules);

  const toggleFold = (key) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const copyFrom = (id) => {
    const source = users.find((u) => u._id === id);
    if (!source) return;
    const sourceRole = roles.find((r) => r.name === source.role) || { name: source.role };
    let map = userAccessMap(source, sourceRole, rules, registry);
    if (customerOnly) map = new Map([...map].filter(([k]) => k.startsWith("customer_portal.")));
    setDraft(map);
    toast.success(`Copied ${displayName(source)}'s access — check it and press Save`);
  };

  const handleSave = async () => {
    setSaving(true);
    const res = await saveUserPermissions(user._id, userGrantsToSave(draft, rules));
    setSaving(false);
    if (!res.success) { toast.error(res.error); return; }
    toast.success(`Saved ${displayName(user)}'s access for both panels`);
    if (me?._id && String(me._id) === String(user._id)) fetchMe?.();
    onSaved?.(res.user);
  };

  const copyChoices = users.filter((u) => u._id !== user._id && isCustomerOnlyUser(u, roles.find((r) => r.name === u.role)) === customerOnly);

  return (
    <>
      {!inModal && onBack && (
        <div className="lg:hidden shrink-0 px-4 sm:px-6 pt-3">
          <button type="button" onClick={onBack} className="inline-flex items-center gap-1 text-[13px] font-semibold text-primary-700">
            <ChevronLeft size={16} /> All users
          </button>
        </div>
      )}

      <header className="shrink-0 px-4 sm:px-6 py-4 border-b border-slate-100 flex flex-wrap items-center gap-3 sm:gap-3.5">
        <Avatar name={displayName(user)} size={44} rounded="rounded-xl" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-lg font-bold text-slate-900 leading-tight">{displayName(user)}</h3>
            <StatusChip status={user.status} />
          </div>
          <div className="text-[13px] text-slate-500 flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
            <span className="flex items-center gap-1.5 min-w-0 max-w-full"><Mail size={14} className="shrink-0" /><span className="truncate">{user.email}</span></span>
            <span className="flex items-center gap-1.5">
              <RoleBadge role={user.role} />
              {customerOnly && user.company && <span className="text-slate-500">{user.company}</span>}
            </span>
          </div>
        </div>
        {!locked && copyChoices.length > 0 && (
          <label className="order-last lg:order-none w-full lg:w-auto flex items-center gap-2 text-[13px] font-medium text-slate-500 whitespace-nowrap">
            <Copy size={14} /> Copy from
            <select
              value=""
              onChange={(e) => { copyFrom(e.target.value); e.target.value = ""; }}
              aria-label="Copy permissions from another user"
              className="flex-1 lg:flex-none min-w-[170px] px-3 py-1.5 text-[13px] bg-white border border-slate-200 rounded-lg text-slate-700 outline-none focus:border-primary-400 focus:ring-2 focus:ring-primary-500/20 cursor-pointer"
            >
              <option value="">Choose user...</option>
              {copyChoices.map((u) => <option key={u._id} value={u._id}>{displayName(u)}</option>)}
            </select>
          </label>
        )}
        {inModal && (
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" aria-label="Close">
            <X size={20} />
          </button>
        )}
      </header>

      <div className="shrink-0 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
        {fullAccess ? (
          <div className="flex items-center gap-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-3 py-1.5 text-[13px] font-medium">
            <ShieldCheck size={16} /> Full-access role: every permission in both panels. Change the role to limit it.
          </div>
        ) : customerOnly ? (
          <div className="flex items-center gap-2 rounded-lg bg-cyan-50 border border-cyan-100 text-cyan-800 px-3 py-1.5 text-[13px] font-medium">
            <Store size={16} /> Customer login — only Customer Portal access can be given
          </div>
        ) : (
          <div role="tablist" aria-label="Panel" className="flex w-full sm:w-auto gap-1 bg-slate-100 rounded-lg p-1 text-[12.5px] sm:text-[13px] font-semibold text-slate-600 whitespace-nowrap">
            {PANEL_TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={panel === t.key}
                onClick={() => setPanel(t.key)}
                className={`flex-1 sm:flex-none px-2 sm:px-3 py-1 rounded-md transition-colors ${panel === t.key ? "bg-white text-primary-700 shadow-sm" : "hover:text-slate-900"}`}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-center gap-3 sm:gap-4 text-[13px] font-semibold text-slate-600">
          {!locked && (
            <>
              <button type="button" onClick={() => setMany(editableCells(visibleMods), true)} className="text-primary-700 hover:text-primary-800">Select all</button>
              <button type="button" onClick={() => setMany(editableCells(visibleMods), false)} className="hover:text-red-600">Clear all</button>
              <span className="w-px h-4 bg-slate-200" />
            </>
          )}
          <button type="button" onClick={() => setExpanded(allOpen ? new Set() : new Set(moduleKeys))} className="hover:text-primary-700">
            {allOpen ? "Collapse all" : "Expand all"}
          </button>
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 min-h-0 overflow-auto border-t border-slate-200 ua-scroll" role="region" aria-label={`${displayName(user)} access`}>
        <table className="w-full lg:min-w-[660px]">
          <thead className="sticky top-0 z-10 bg-white shadow-[0_1px_0_0_#e2e8f0]">
            <tr className="text-[13px] text-slate-600">
              <th className="sticky left-0 z-[11] bg-white text-left px-3 sm:px-6 py-2.5 font-semibold text-[12px] sm:text-[13px]">What {first} can access</th>
              {actions.map((a) => (
                <th key={a} className="px-0 sm:px-2 py-2.5 font-semibold text-[10px] sm:text-[13px] tracking-tight sm:tracking-normal w-[46px] sm:w-[64px] lg:w-[76px] text-center">
                  {ACTION_LABELS[a] || a}
                </th>
              ))}
            </tr>
          </thead>
          {sections.map((section) => {
            const Icon = SECTION_ICON[section.key] || LayoutGrid;
            return (
              <tbody key={section.key}>
                <tr>
                  <td colSpan={actions.length + 1} className="px-4 sm:px-6 pt-[18px] pb-2">
                    <span className="ua-sec-label"><span className="ua-sec-ico"><Icon size={14} /></span>{section.label}</span>
                  </td>
                </tr>
                {section.modules.map((mod) => {
                  const open = expanded.has(mod.key);
                  return [
                    <tr key={mod.key} className="border-t border-slate-100 bg-slate-50">
                      <td className="sticky left-0 z-[5] bg-slate-50 pl-2 sm:pl-5 pr-2 sm:pr-3 py-2.5">
                        <button type="button" onClick={() => toggleFold(mod.key)} aria-expanded={open} className="flex items-start gap-2 text-left w-full">
                          <ChevronRight size={16} className={`mt-0.5 shrink-0 text-slate-400 transition-transform ${open ? "rotate-90" : ""}`} />
                          <span className="min-w-0">
                            <span className="font-bold text-[13.5px] sm:text-[14px] text-slate-900">{mod.label}</span>
                            {mod.description && <span className="hidden sm:block text-xs text-slate-500 line-clamp-1">{mod.description}</span>}
                          </span>
                        </button>
                      </td>
                      {actions.map((a) => (
                        <td key={a} className="text-center px-0 sm:px-2">
                          <GroupBox
                            state={moduleState(mod, a)}
                            disabled={locked || editableCells([mod], a).length === 0}
                            onClick={() => toggleModuleAction(mod, a)}
                            title={`${ACTION_LABELS[a] || a} across all of ${mod.label}`}
                          />
                        </td>
                      ))}
                    </tr>,
                    ...(open ? mod.submodules.map((sub) => (
                      <tr key={`${mod.key}.${sub.key}`} className="border-t border-slate-100 hover:bg-slate-50">
                        <td className="sticky left-0 z-[5] bg-white pl-8 sm:pl-12 pr-2 sm:pr-3 py-2 text-[13px] text-slate-700">{sub.label}</td>
                        {actions.map((a) => {
                          if (!sub.actions.includes(a)) return <td key={a} className="text-center px-0 sm:px-2"><span className="ua-dash" /></td>;
                          const s = stateOf(mod.key, sub.key, a);
                          return (
                            <td key={a} className="text-center px-0 sm:px-2">
                              <Box
                                state={s}
                                disabled={locked || s.locked}
                                onClick={() => setDraft((prev) => toggle(prev, rules, mod.key, sub.key, a))}
                                title={`${ACTION_LABELS[a] || a} — ${mod.label} / ${sub.label}`}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    )) : []),
                  ];
                })}
              </tbody>
            );
          })}
        </table>
      </div>

      <footer className="shrink-0 border-t border-slate-200 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className={`text-[13px] flex items-center gap-2 ${dirty ? "text-amber-700" : "text-slate-400"}`}>
          {dirty ? (
            <><span className="w-2 h-2 rounded-full bg-amber-500" />You have unsaved changes (marked in orange)</>
          ) : readOnly ? (
            "You can view this user's access but not change it"
          ) : (
            "Tick a box to give access · saved for both portals"
          )}
        </div>
        <div className="flex gap-2 ml-auto">
          <button
            type="button"
            onClick={() => (inModal ? onClose?.() : setDraft(saved))}
            disabled={!inModal && (!dirty || saving)}
            className="inline-flex items-center gap-1.5 border border-slate-200 bg-white hover:bg-slate-50 rounded-lg px-3 py-1.5 text-[13px] font-medium text-slate-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {inModal ? "Close" : "Cancel"}
          </button>
          {!locked && (
            <button
              type="button"
              onClick={handleSave}
              disabled={!dirty || saving}
              className="inline-flex items-center gap-1.5 bg-primary-600 hover:bg-primary-700 text-white rounded-lg px-3.5 py-1.5 text-[13px] font-semibold disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              {saving ? "Saving..." : "Save"}
            </button>
          )}
        </div>
      </footer>
    </>
  );
}

export default UserPermissionEditor;
