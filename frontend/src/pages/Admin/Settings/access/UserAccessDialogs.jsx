import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Briefcase, Store, LayoutGrid, Eye, X, Mail, Lock, SlidersHorizontal, Check, ShieldCheck, Loader2,
  ClipboardList, Package, TrendingUp, Users, Truck, FileText, HeartPulse,
} from "lucide-react";

import { useAdminStore } from "../../../../store/adminStore";
import { ACTION_LABELS } from "../../../../utils/grants";
import { PORTALS, sectionsFor, has, idOf, isFullAccessRole, isCustomerOnlyUser, userAccessMap, roleOfUser } from "./accessMatrix";
import { AccessDialog, Avatar, RoleBadge, StatusChip, displayName } from "./accessUi";
import { UserPermissionEditor } from "./UserPermissionEditor";

/**
 * The two popups Internal User Management opens from a row (identical in both
 * repositories):
 *
 *   UserAccessViewDialog         read-only: only what the account can open and do.
 *   UserPermissionsEditorDialog  the per-user permission table (Access button).
 *
 * Both load the two-panel registry and the roles on first use.
 */

const SECTION_ICON = { [PORTALS.EMPLOYEE]: Briefcase, [PORTALS.CUSTOMER]: Store, both: LayoutGrid };
const MODULE_ICONS = [
  [/work|queue|task/i, ClipboardList],
  [/inventor|stock/i, Package],
  [/sales|lead|quot/i, TrendingUp],
  [/hr|people|employee/i, HeartPulse],
  [/order|o2d|dispatch|delivery/i, Truck],
  [/customer/i, Store],
  [/admin|user|role/i, ShieldCheck],
  [/report|doc|file/i, FileText],
];
const moduleIcon = (mod) => (MODULE_ICONS.find(([re]) => re.test(`${mod.key} ${mod.label}`)) || [null, LayoutGrid])[1];

/** The store's current copy of an account, so a save shows straight away. */
const useLiveUser = (picked) => {
  const live = useAdminStore((s) => (picked ? s.users.find((u) => u._id === picked._id) : null));
  return picked ? live || picked : null;
};

/** Registry + roles, fetched once for the popups. */
export function useAccessData(enabled) {
  const { accessRegistry, roles, fetchAccessControl, accessLoading, accessError } = useAdminStore();
  const asked = useRef(false);
  useEffect(() => {
    if (!enabled || asked.current || accessRegistry) return;
    asked.current = true;
    fetchAccessControl();
  }, [enabled, accessRegistry, fetchAccessControl]);
  return { registry: accessRegistry, roles, loading: accessLoading, error: accessError, retry: fetchAccessControl };
}

function Loading({ error, retry, onClose }) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 p-10 text-center">
      {error ? (
        <>
          <p className="text-sm font-semibold text-red-600">{error}</p>
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className="border border-slate-200 bg-white hover:bg-slate-50 rounded-lg px-3 py-1.5 text-[13px] font-medium text-slate-700">Close</button>
            <button type="button" onClick={retry} className="bg-primary-600 hover:bg-primary-700 text-white rounded-lg px-3 py-1.5 text-[13px] font-semibold">Retry</button>
          </div>
        </>
      ) : (
        <Loader2 className="animate-spin text-slate-400" size={28} role="status" aria-label="Loading permissions" />
      )}
    </div>
  );
}

/** Read-only: what the account can open and do, nothing else. */
export function UserAccessViewDialog({ user: picked, onClose, onChangeAccess, canChange = true }) {
  const user = useLiveUser(picked);
  const { registry, roles, error, retry } = useAccessData(!!user);
  const role = user ? roleOfUser(user, roles) : null;
  const rules = useMemo(() => registry?.rules ?? {}, [registry]);
  const [tab, setTab] = useState("granted");
  useEffect(() => { setTab("granted"); }, [user?._id]);
  const map = useMemo(() => (user && registry ? userAccessMap(user, role, rules, registry) : new Map()), [user, role, rules, registry]);

  const fullAccess = isFullAccessRole(role);
  const customerOnly = user ? isCustomerOnlyUser(user, role) : false;
  /** Sections -> modules -> sub-modules with the actions that pass `pick`; empty ones drop out. */
  const listBy = (pick) => (registry
    ? sectionsFor(registry, "all").map((s) => ({
      ...s,
      modules: s.modules
        .filter((m) => !customerOnly || m.key === "customer_portal")
        .map((m) => ({
          ...m,
          subs: m.submodules
            .map((sub) => ({ ...sub, granted: sub.actions.filter((a) => pick(has(map, idOf(m.key, sub.key), a))) }))
            .filter((sub) => sub.granted.length),
        }))
        .filter((m) => m.subs.length),
    })).filter((s) => s.modules.length)
    : []);
  const granted = listBy((on) => on);
  // A full-access role holds everything, so nothing is missing.
  const missing = fullAccess ? [] : listBy((on) => !on);
  const countOf = (list) => list.reduce((n, s) => n + s.modules.length, 0);

  const first = user ? displayName(user).split(" ")[0] : "";
  return (
    <AccessDialog open={!!user} onClose={onClose} label={user ? `${displayName(user)}'s permissions` : "Permissions"} maxWidth="max-w-3xl" fullHeight={false}>
      {user && (
        <>
          <header className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-100 flex items-center gap-3.5">
            <Avatar name={displayName(user)} size={44} rounded="rounded-xl" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-lg font-bold text-slate-900 leading-tight">{displayName(user)}</h3>
                <StatusChip status={user.status} />
              </div>
              <div className="text-[13px] text-slate-500 flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
                <span className="flex items-center gap-1.5 min-w-0 max-w-full"><Mail size={14} className="shrink-0" /><span className="truncate">{user.email}</span></span>
                <RoleBadge role={user.role} />
              </div>
            </div>
            <button type="button" onClick={onClose} className="self-start p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" aria-label="Close">
              <X size={20} />
            </button>
          </header>
          <div className="shrink-0 px-5 sm:px-6 py-2.5 bg-slate-50 border-b border-slate-100 text-[12.5px] text-slate-500 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <span className="flex items-center gap-2 min-w-0">
              {tab === "granted" ? <Eye size={14} className="shrink-0" /> : <Lock size={14} className="shrink-0" />}
              <span>
                {tab === "granted" ? <>What {first} can open and do.</> : <>What {first} cannot open or do.</>}
                {" "}Read-only{canChange ? <> — use <b className="text-slate-700">Access</b> to change it.</> : "."}
              </span>
            </span>
            {registry && (
              <div role="tablist" aria-label="Show" className="ua-seg" data-on={tab}>
                <span className="ua-seg-pill" aria-hidden="true" />
                <button type="button" role="tab" aria-selected={tab === "granted"} onClick={() => setTab("granted")} className="ua-seg-btn">
                  <Check size={13} strokeWidth={2.5} /> Has access <span className="ua-seg-n">{countOf(granted)}</span>
                </button>
                <button type="button" role="tab" aria-selected={tab === "missing"} onClick={() => setTab("missing")} className="ua-seg-btn">
                  <Lock size={12} /> No access <span className="ua-seg-n">{countOf(missing)}</span>
                </button>
              </div>
            )}
          </div>
          {!registry ? (
            <Loading error={error} retry={retry} onClose={onClose} />
          ) : (
            <div className="flex-1 min-h-0 overflow-y-auto ua-scroll px-5 sm:px-6 py-5 flex flex-col gap-6">
              {fullAccess && (
                <div className="flex items-center gap-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-3 py-2 text-[13px] font-medium">
                  <ShieldCheck size={16} /> Full-access role: {first} has every permission in both panels.
                </div>
              )}
              {tab === "missing" ? (
                missing.length ? missing.map((s) => {
                  const Icon = SECTION_ICON[s.key] || LayoutGrid;
                  return (
                    <section key={s.key} className="flex flex-col gap-3">
                      <span className="ua-sec-label"><span className="ua-sec-ico"><Icon size={14} /></span>{s.label}</span>
                      <div className="flex flex-col gap-3">
                        {s.modules.map((m) => {
                          const MIcon = moduleIcon(m);
                          // Nothing at all in this module: every sub-module, every action.
                          const noneAtAll = m.subs.length === m.submodules.length
                            && m.subs.every((sub) => sub.granted.length === sub.actions.length);
                          return (
                            <div key={m.key} className="ua-mod-card">
                              <div className="ua-mod-head">
                                <span className="ua-mod-ico ua-mod-ico-off"><MIcon size={16} /></span>
                                <div className="min-w-0 flex-1">
                                  <div className="font-bold text-[14px] text-slate-900">{m.label}</div>
                                  {m.description && <div className="text-xs text-slate-500 truncate">{m.description}</div>}
                                </div>
                                <span className="ua-off-badge shrink-0 text-[11px] font-medium rounded-full px-2 py-0.5">
                                  {noneAtAll ? "No access" : "Partly"}
                                </span>
                              </div>
                              {m.subs.map((sub) => (
                                <div key={sub.key} className="ua-mod-row">
                                  <span className="text-[13px] font-medium text-slate-500">{sub.label}</span>
                                  <span className="flex flex-wrap justify-end gap-1">
                                    {sub.granted.map((a) => (
                                      <span key={a} className="ua-act-chip off"><span className="ck"><X size={9} strokeWidth={3} /></span>{ACTION_LABELS[a] || a}</span>
                                    ))}
                                  </span>
                                </div>
                              ))}
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  );
                }) : (
                  <div className="flex flex-col items-center justify-center text-center py-14 px-6">
                    <span className="w-14 h-14 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center mb-4"><ShieldCheck size={28} /></span>
                    <h4 className="text-base font-bold text-slate-900">Nothing is missing</h4>
                    <p className="text-sm text-slate-500 mt-1 max-w-xs">{displayName(user)} can open and do everything{customerOnly ? " in the Customer Portal" : " in both portals"}.</p>
                  </div>
                )
              ) : granted.length ? granted.map((s) => {
                const Icon = SECTION_ICON[s.key] || LayoutGrid;
                return (
                  <section key={s.key} className="flex flex-col gap-3">
                    <span className="ua-sec-label"><span className="ua-sec-ico"><Icon size={14} /></span>{s.label}</span>
                    <div className="flex flex-col gap-3">
                      {s.modules.map((m) => {
                        const MIcon = moduleIcon(m);
                        return (
                          <div key={m.key} className="ua-mod-card">
                            <div className="ua-mod-head">
                              <span className="ua-mod-ico"><MIcon size={16} /></span>
                              <div className="min-w-0">
                                <div className="font-bold text-[14px] text-slate-900">{m.label}</div>
                                {m.description && <div className="text-xs text-slate-500 truncate">{m.description}</div>}
                              </div>
                            </div>
                            {m.subs.map((sub) => (
                              <div key={sub.key} className="ua-mod-row">
                                <span className="text-[13px] font-medium text-slate-700">{sub.label}</span>
                                <span className="flex flex-wrap justify-end gap-1">
                                  {sub.granted.map((a) => (
                                    <span key={a} className="ua-act-chip"><span className="ck"><Check size={9} strokeWidth={3} /></span>{ACTION_LABELS[a] || a}</span>
                                  ))}
                                </span>
                              </div>
                            ))}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              }) : (
                <div className="flex flex-col items-center justify-center text-center py-14 px-6">
                  <span className="w-14 h-14 rounded-2xl bg-amber-50 text-amber-700 flex items-center justify-center mb-4"><Lock size={28} /></span>
                  <h4 className="text-base font-bold text-slate-900">No access yet</h4>
                  <p className="text-sm text-slate-500 mt-1 max-w-xs">{displayName(user)} can&apos;t open anything in either portal yet.</p>
                  {canChange && (
                    <button type="button" onClick={onChangeAccess} className="mt-5 inline-flex items-center gap-1.5 bg-primary-600 hover:bg-primary-700 text-white rounded-lg px-3.5 py-1.5 text-[13px] font-semibold">
                      <SlidersHorizontal size={14} /> Give access
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          <footer className="shrink-0 border-t border-slate-100 px-5 sm:px-6 py-3 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="border border-slate-200 bg-white hover:bg-slate-50 rounded-lg px-3 py-1.5 text-[13px] font-medium text-slate-700">Close</button>
            {canChange && !fullAccess && (
              <button type="button" onClick={onChangeAccess} className="inline-flex items-center gap-1.5 bg-primary-600 hover:bg-primary-700 text-white rounded-lg px-3.5 py-1.5 text-[13px] font-semibold">
                <SlidersHorizontal size={14} /> Change access
              </button>
            )}
          </footer>
        </>
      )}
    </AccessDialog>
  );
}

/** The per-user permission table in a popup (Access button). Asks before closing over unsaved ticks. */
export function UserPermissionsEditorDialog({ user: picked, users = [], onClose, readOnly = false }) {
  const user = useLiveUser(picked);
  const { registry, roles, error, retry } = useAccessData(!!user);
  const [dirty, setDirty] = useState(false);
  const role = user ? roleOfUser(user, roles) : null;
  const close = useCallback(() => {
    if (dirty && !window.confirm(`You have unsaved changes for ${displayName(user)}. Close without saving?`)) return;
    setDirty(false);
    onClose?.();
  }, [dirty, user, onClose]);
  return (
    <AccessDialog open={!!user} onClose={close} label={user ? `${displayName(user)} access` : "Access"}>
      {user && (registry ? (
        <UserPermissionEditor
          user={user}
          role={role}
          registry={registry}
          users={users}
          roles={roles}
          readOnly={readOnly}
          inModal
          onClose={close}
          onDirtyChange={setDirty}
        />
      ) : <Loading error={error} retry={retry} onClose={onClose} />)}
    </AccessDialog>
  );
}

export const moduleIconFor = moduleIcon;
export { Users as UsersIcon };
export default { UserAccessViewDialog, UserPermissionsEditorDialog, useAccessData };
