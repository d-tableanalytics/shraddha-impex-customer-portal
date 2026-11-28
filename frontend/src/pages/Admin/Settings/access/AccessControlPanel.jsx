import { useEffect, useMemo, useRef, useState } from "react";
import {
  Save, Loader2, ShieldCheck, Plus, Trash2, Users, Store, X, Search, ChevronRight, ChevronDown,
  Copy, Pencil, Mail, Lock, UserCog, ArrowLeft, Sparkles,
} from "lucide-react";
import toast from "react-hot-toast";

import { useAdminStore } from "../../../../store/adminStore";
import { useUserStore } from "../../../../store/userStore";
import { Card, CardContent } from "../../../../components/ui/Card";
import { Button } from "../../../../components/ui/Button";
import { Modal } from "../../../../components/ui/Modal";
import { Input } from "../../../../components/ui/Input";
import { ConfirmationDialog } from "../../../../components/ui/ConfirmationDialog";
import { canAction, canManageRoles } from "../../../../utils/permissions";
import { ACTION_LABELS } from "../../../../utils/grants";
import {
  PORTALS, PORTAL_LABELS, SECTION_ORDER, isFullAccessRole, toMap, setCell, toggle, sameMap,
  subPortals, sectionsFor, fullMap, roleMap, roleGrantsToSave, roleCellState,
  userCellState, extrasToSave, extraCount, changesBySection,
} from "./accessMatrix";

/**
 * Roles & Permissions - ONE page for BOTH panels.
 *
 * The ERP (Employee Portal) and the Customer Portal share one database, so the
 * same roles and accounts are configured from either panel, on this same
 * screen (it is identical in both repositories):
 *
 *   left   every role, each a dropdown of the accounts that hold it.
 *   right  the selected ROLE's matrix, or the selected USER's access: the
 *          role's ticks (fixed, blue) plus extra ticks for that account alone
 *          (green). Rows are grouped by panel - ERP, Customer Portal, both.
 *
 * Saves send `scope: 'all'`, so the server takes every cell from the request
 * (backend/utils/portalGrants.js). The per-box rules live in ./accessMatrix.js.
 */

const FILTERS = [
  { key: "all", label: "All panels" },
  { key: PORTALS.EMPLOYEE, label: PORTAL_LABELS[PORTALS.EMPLOYEE] },
  { key: PORTALS.CUSTOMER, label: PORTAL_LABELS[PORTALS.CUSTOMER] },
];

const SECTION_TONE = {
  [PORTALS.EMPLOYEE]: "bg-primary-50 text-primary-700 border-primary-200",
  [PORTALS.CUSTOMER]: "bg-sky-50 text-sky-700 border-sky-200",
  both: "bg-slate-100 text-slate-600 border-slate-200",
};

const AVATAR_TONES = [
  "bg-rose-100 text-rose-700",
  "bg-primary-100 text-primary-700",
  "bg-emerald-100 text-emerald-700",
  "bg-amber-100 text-amber-700",
  "bg-violet-100 text-violet-700",
  "bg-sky-100 text-sky-700",
];

const displayName = (u) => u?.user || u?.customerName || u?.email || "Unnamed";

function Avatar({ name = "", size = 36 }) {
  const text = String(name).trim();
  const words = text.split(/\s+/).filter(Boolean);
  const initials =
    (words.length > 1 ? words.slice(0, 2).map((w) => w[0]).join("") : (words[0] || "").slice(0, 2)).toUpperCase() || "?";
  const seed = [...text].reduce((n, c) => n + c.charCodeAt(0), 0);
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.36) }}
      className={`shrink-0 inline-flex items-center justify-center rounded-xl font-bold ${AVATAR_TONES[seed % AVATAR_TONES.length]}`}
    >
      {initials}
    </span>
  );
}

function RoleBadge({ role }) {
  const [label, tone] = isFullAccessRole(role)
    ? ["Full access", "bg-amber-50 text-amber-700 border-amber-200"]
    : role.portalOnly
      ? ["Customer only", "bg-sky-50 text-sky-700 border-sky-200"]
      : role.isSystem
        ? ["Built-in", "bg-slate-100 text-slate-600 border-slate-200"]
        : ["Custom", "bg-success-50 text-success-600 border-success-200"];
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase tracking-wide ${tone}`}>
      {label}
    </span>
  );
}

function TriCheckbox({ state, onChange, title, disabled }) {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "some";
  }, [state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={state === "all"}
      onChange={onChange}
      disabled={disabled}
      title={title}
      aria-label={title}
      className="w-[18px] h-[18px] accent-primary-600 cursor-pointer disabled:cursor-default"
    />
  );
}

// ---------------------------------------------------------------------------

export function AccessControlPanel() {
  const {
    roles, users, accessRegistry: registry, accessLoading, accessError, accessUsersError,
    fetchAccessControl, updateRole, createRole, deleteRole, saveUserExtraAccess,
  } = useAdminStore();
  const me = useUserStore((s) => s.user);
  const fetchMe = useUserStore((s) => s.fetchUser);

  /** What is open on the right: a role, or one account. */
  const [selection, setSelection] = useState({ type: "role", id: null });
  const [openRoles, setOpenRoles] = useState(() => new Set());
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [expanded, setExpanded] = useState(() => new Set());
  const [draft, setDraft] = useState(() => new Map());
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newRoleName, setNewRoleName] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [editing, setEditing] = useState(false);

  const allowed = canManageRoles(me);
  const mayCreateRole = canAction(me, "administration", "roles", "create");
  const mayEditRole = canAction(me, "administration", "roles", "edit");
  const mayDeleteRole = canAction(me, "administration", "roles", "delete");
  const mayEditUser = canAction(me, "administration", "users", "edit");

  useEffect(() => {
    if (allowed) fetchAccessControl();
  }, [allowed, fetchAccessControl]);

  const rules = useMemo(() => registry?.rules ?? {}, [registry]);

  const usersByRole = useMemo(() => {
    const map = new Map();
    for (const u of users || []) {
      if (!map.has(u.role)) map.set(u.role, []);
      map.get(u.role).push(u);
    }
    for (const list of map.values()) list.sort((a, b) => displayName(a).localeCompare(displayName(b)));
    return map;
  }, [users]);

  const selectedUser = selection.type === "user" ? (users || []).find((u) => u._id === selection.id) || null : null;
  const userMode = !!selectedUser;
  const selectedRole = useMemo(() => {
    if (selection.type === "user") return roles.find((r) => r.name === selectedUser?.role) || null;
    return roles.find((r) => r._id === selection.id) || roles[0] || null;
  }, [roles, selection, selectedUser]);

  // The saved state the draft is compared against.
  const savedRoleCells = useMemo(() => roleMap(selectedRole, rules), [selectedRole, rules]);
  const savedExtras = useMemo(
    () => (selectedUser ? toMap(extrasToSave(toMap(selectedUser.extraGrants || []), savedRoleCells, rules)) : new Map()),
    [selectedUser, savedRoleCells, rules],
  );
  const saved = userMode ? savedExtras : savedRoleCells;

  // Re-seed when another role/user opens or the server sends a newer copy.
  const seedKey = `${selection.type}:${selectedUser?._id ?? selectedRole?._id}:${selectedRole?.updatedAt}:${JSON.stringify(selectedUser?.extraGrants ?? null)}:${!!registry}`;
  useEffect(() => {
    setDraft(saved);
    const open = new Set();
    for (const id of [...savedRoleCells.keys(), ...savedExtras.keys()]) open.add(id.split(".")[0]);
    setExpanded(open);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedKey]);

  /**
   * Scrolling, on a large screen.
   *
   * The two panes are exactly one screen tall. The PAGE scrolls first - the
   * heading moves away until the panes' tops meet the app's top bar - and only
   * then do the role list and the permission table scroll inside themselves.
   * Until that point their own scrolling is switched off, so the mouse wheel
   * moves the page even when the pointer is over the table. Scrolling back up
   * past the table's first row moves the page again (normal scroll chaining).
   */
  const gridRef = useRef(null);
  const matrixRef = useRef(null);
  const [panesLocked, setPanesLocked] = useState(true);
  const hasRegistry = !!registry;
  useEffect(() => {
    let scroller = gridRef.current?.parentElement || null;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) return undefined;
    const update = () =>
      setPanesLocked(scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2);
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      scroller.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [hasRegistry]);

  // Opening another role or user starts its table at the top.
  const selectionKey = `${selection.type}:${selection.id}`;
  useEffect(() => {
    if (matrixRef.current) matrixRef.current.scrollTop = 0;
  }, [selectionKey]);
  const paneScroll = panesLocked ? "lg:overflow-y-auto" : "lg:overflow-y-hidden";

  const dirty = !sameMap(draft, saved);

  /** Ask before throwing away unsaved ticks. Returns false if the user stayed. */
  const select = (next) => {
    const same = next.type === selection.type && next.id === selection.id;
    if (!same && dirty && !window.confirm("You have unsaved changes. Discard them?")) return false;
    setSelection(next);
    return true;
  };

  /**
   * Clicking a role's NAME opens it and shows its users. Clicking the role
   * that is already open folds its user list away again.
   */
  const openRole = (role, isActive) => {
    if (isActive) {
      toggleOpenRole(role.name);
      return;
    }
    if (!select({ type: "role", id: role._id })) return;
    setOpenRoles((prev) => new Set(prev).add(role.name));
  };

  const toggleOpenRole = (name) =>
    setOpenRoles((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  // Search matches a role by name, or by any of its accounts.
  const q = search.trim().toLowerCase();
  const listed = useMemo(() => roles
    .map((role) => {
      const all = usersByRole.get(role.name) || [];
      if (!q) return { role, members: all, forced: false };
      const roleHit = role.name.toLowerCase().includes(q) || (role.description || "").toLowerCase().includes(q);
      const members = all.filter((u) => `${displayName(u)} ${u.email || ""}`.toLowerCase().includes(q));
      if (!roleHit && members.length === 0) return null;
      return { role, members: roleHit ? all : members, forced: members.length > 0 && !roleHit };
    })
    .filter(Boolean), [roles, usersByRole, q]);

  if (!allowed) {
    return (
      <Card>
        <CardContent className="p-10 text-center">
          <ShieldCheck className="mx-auto mb-3 text-slate-300" size={32} />
          <p className="text-sm font-semibold text-slate-700">You do not have permission to manage roles.</p>
        </CardContent>
      </Card>
    );
  }
  if (!registry && accessError) {
    return (
      <Card>
        <CardContent className="p-8 text-center">
          <p className="text-sm font-semibold text-error-600">{accessError}</p>
          <Button size="sm" variant="outline" className="mt-3" onClick={fetchAccessControl}>Retry</Button>
        </CardContent>
      </Card>
    );
  }
  if (!registry || (accessLoading && roles.length === 0)) {
    return (
      <div className="flex justify-center p-12" role="status" aria-label="Loading roles and permissions">
        <Loader2 className="animate-spin text-slate-400" size={32} />
      </div>
    );
  }

  const actions = registry.actions || [];
  const fullAccess = isFullAccessRole(selectedRole);
  const readOnly = userMode ? !mayEditUser || fullAccess : !mayEditRole || fullAccess || !selectedRole;
  const sections = sectionsFor(registry, filter);
  const changes = dirty ? changesBySection(registry, draft, saved) : {};

  const stateOf = (moduleKey, subKey, action) =>
    userMode
      ? userCellState({ role: selectedRole, roleCells: savedRoleCells, extras: draft, savedExtras, rules, moduleKey, subKey, action })
      : roleCellState({ role: selectedRole, draft, saved: savedRoleCells, rules, moduleKey, subKey, action });

  const toggleOne = (moduleKey, subKey, action) => setDraft((prev) => toggle(prev, rules, moduleKey, subKey, action));

  const toggleRow = (moduleKey, sub) => {
    const open = sub.actions.filter((a) => !stateOf(moduleKey, sub.key, a).locked);
    if (!open.length) return;
    const allOn = open.every((a) => stateOf(moduleKey, sub.key, a).checked);
    setDraft((prev) => open.reduce((d, a) => setCell(d, rules, moduleKey, sub.key, a, !allOn), prev));
  };

  const openCells = (mod, action) =>
    mod.submodules.filter((s) => s.actions.includes(action) && !stateOf(mod.key, s.key, action).locked);

  const moduleState = (mod, action) => {
    const cells = mod.submodules.filter((s) => s.actions.includes(action));
    if (!cells.length) return "none";
    const on = cells.filter((s) => stateOf(mod.key, s.key, action).checked).length;
    return on === 0 ? "off" : on === cells.length ? "all" : "some";
  };

  const toggleModuleAction = (mod, action) => {
    const cells = openCells(mod, action);
    if (!cells.length) return;
    const allOn = cells.every((s) => stateOf(mod.key, s.key, action).checked);
    setDraft((prev) => cells.reduce((d, s) => setCell(d, rules, mod.key, s.key, action, !allOn), prev));
  };

  const toggleExpanded = (key) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const allModuleKeys = sections.flatMap((s) => s.modules.map((m) => m.key));
  const allOpen = allModuleKeys.length > 0 && allModuleKeys.every((k) => expanded.has(k));

  // ---- writes --------------------------------------------------------------
  const handleSave = async () => {
    setSaving(true);
    if (userMode) {
      const res = await saveUserExtraAccess(selectedUser._id, extrasToSave(draft, savedRoleCells, rules));
      setSaving(false);
      if (!res.success) return toast.error(res.error);
      toast.success(`Saved extra access for ${displayName(selectedUser)}.`);
      if (me?._id && String(me._id) === String(selectedUser._id)) fetchMe();
      return;
    }
    const res = await updateRole(selectedRole._id, { grants: roleGrantsToSave(draft, rules), scope: "all" });
    setSaving(false);
    if (!res.success) return toast.error(res.error);
    toast.success(`Saved permissions for ${selectedRole.name}.`);
    if (me?.role === selectedRole.name) fetchMe();
  };

  const handleCreate = async () => {
    const name = newRoleName.trim();
    if (!name) return;
    const res = await createRole({ name, description: "", grants: [], scope: "all" });
    if (!res.success) return toast.error(res.error);
    toast.success(`Role "${name}" created. It starts with no access.`);
    setNewRoleName("");
    setCreating(false);
    setSelection({ type: "role", id: res.role._id });
  };

  const handleDelete = async () => {
    const role = confirmDelete;
    setConfirmDelete(null);
    if (!role) return;
    const res = await deleteRole(role._id);
    if (!res.success) return toast.error(res.error);
    toast.success(`Role "${role.name}" deleted.`);
    setSelection({ type: "role", id: null });
  };

  const copyFrom = (sourceId) => {
    const source = roles.find((r) => r._id === sourceId);
    if (!source) return;
    setDraft(isFullAccessRole(source) ? fullMap(registry) : roleMap(source, rules));
    toast.success(`Copied ${source.name}'s permissions. Nothing is saved until you press Save.`);
  };

  const memberCount = (role) => (usersByRole.size || users?.length ? (usersByRole.get(role.name) || []).length : role.userCount ?? 0);
  // Same order as the sections on screen: ERP, Customer Portal, both.
  const changeSummary = SECTION_ORDER.filter((section) => changes[section] > 0)
    .map((section) => `${changes[section]} in ${section === "both" ? "both panels" : PORTAL_LABELS[section]}`)
    .join(" · ");

  return (
    // Large screens: the panes are one screen tall - the window minus the app's
    // top bar (4rem) and the page's bottom padding (2rem) - so when the page is
    // scrolled to the end their tops sit right under the top bar.
    <div
      ref={gridRef}
      className="grid grid-cols-1 lg:grid-cols-[320px_1fr] lg:grid-rows-[minmax(0,1fr)] gap-5 items-start lg:items-stretch lg:h-[calc(100vh-6rem)] lg:min-h-[480px]"
    >
      {/* ---- Roles, each a dropdown of its users ----------------------------- */}
      <Card className="lg:h-full flex flex-col">
        <CardContent className="p-0 flex flex-col min-h-0 flex-1">
          <header className="flex items-center justify-between gap-2 px-4 py-3.5 border-b border-slate-100">
            <div>
              <h3 className="text-[15px] font-bold text-slate-900">Roles &amp; users</h3>
              <p className="text-xs text-slate-500 mt-0.5">Click a role to see its users</p>
            </div>
            {mayCreateRole && (
              <Button size="sm" variant="primary" onClick={() => setCreating(true)}>
                <Plus size={14} className="mr-1" /> New Role
              </Button>
            )}
          </header>

          <div className="p-3 border-b border-slate-100">
            <div className="relative">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 z-10 text-slate-400 pointer-events-none" />
              <Input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search roles or users..."
                aria-label="Search roles or users"
                className="pl-9 py-2 text-sm"
              />
            </div>
          </div>

          {creating && (
            <div className="p-3 border-b border-slate-100 bg-slate-50 flex flex-col gap-2">
              <Input
                autoFocus
                value={newRoleName}
                onChange={(e) => setNewRoleName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleCreate()}
                placeholder="Role name, e.g. Dispatch Supervisor"
                aria-label="New role name"
                className="text-sm"
              />
              <div className="flex items-center gap-2">
                <Button size="sm" variant="primary" onClick={handleCreate} disabled={!newRoleName.trim()}>Create</Button>
                <Button size="sm" variant="ghost" onClick={() => { setCreating(false); setNewRoleName(""); }} aria-label="Cancel new role">
                  <X size={14} />
                </Button>
              </div>
            </div>
          )}

          {accessUsersError && (
            <p className="px-4 py-2 text-xs text-slate-500 border-b border-slate-100">
              User lists are unavailable: {accessUsersError}
            </p>
          )}

          <ul className={`p-2 flex flex-col gap-1 flex-1 min-h-0 overflow-y-auto max-h-[28rem] lg:max-h-none ${paneScroll}`} aria-label="Roles">
            {listed.length === 0 && (
              <li className="px-2 py-6 text-center text-sm text-slate-500">Nothing matches “{search}”.</li>
            )}
            {listed.map(({ role, members, forced }) => {
              const roleActive = !userMode && selectedRole?._id === role._id;
              const isOpen = forced || openRoles.has(role.name);
              const count = memberCount(role);
              return (
                <li key={role._id}>
                  <div
                    className={`flex items-center rounded-xl border transition-colors ${
                      roleActive ? "bg-primary-50 border-primary-200" : "border-transparent hover:bg-slate-50"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => openRole(role, roleActive)}
                      aria-current={roleActive ? "true" : undefined}
                      data-role-name={role.name}
                      className="flex-1 min-w-0 flex items-center gap-3 pl-3 py-2.5 text-left"
                    >
                      <Avatar name={role.name} size={34} />
                      <span className="flex-1 min-w-0">
                        <span className="flex items-center gap-1.5">
                          <span className={`text-sm font-semibold truncate ${roleActive ? "text-primary-800" : "text-slate-900"}`}>
                            {role.name}
                          </span>
                          {isFullAccessRole(role) && <ShieldCheck size={14} className="shrink-0 text-amber-500" aria-label="Full access" />}
                          {role.portalOnly && <Store size={14} className="shrink-0 text-sky-500" aria-label="Customer only" />}
                        </span>
                        <span className="flex items-center gap-1 mt-0.5 text-xs text-slate-500">
                          <Users size={12} /> {count} {count === 1 ? "user" : "users"}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleOpenRole(role.name)}
                      aria-expanded={isOpen}
                      aria-label={`${isOpen ? "Hide" : "Show"} users of ${role.name}`}
                      className="px-3 py-3 text-slate-400 hover:text-slate-700"
                    >
                      {isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                    </button>
                  </div>

                  {isOpen && (
                    <ul className="ml-6 mt-1 mb-2 pl-3 border-l-2 border-slate-200 flex flex-col gap-0.5" aria-label={`Users of ${role.name}`}>
                      {members.length === 0 ? (
                        <li className="px-2 py-2 text-[13px] text-slate-500">No users on this role yet.</li>
                      ) : (
                        members.map((u) => {
                          const active = userMode && selectedUser?._id === u._id;
                          const extra = extraCount(u, role, rules);
                          const suspended = (u.status || "Active") !== "Active";
                          return (
                            <li key={u._id}>
                              <button
                                type="button"
                                onClick={() => select({ type: "user", id: u._id })}
                                aria-current={active ? "true" : undefined}
                                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors ${
                                  active ? "bg-primary-50 ring-1 ring-primary-200" : "hover:bg-slate-50"
                                } ${suspended ? "opacity-60" : ""}`}
                              >
                                <Avatar name={displayName(u)} size={28} />
                                <span className="flex-1 min-w-0">
                                  <span className={`block text-[13px] font-semibold truncate ${active ? "text-primary-800" : "text-slate-800"}`}>
                                    {displayName(u)}
                                  </span>
                                  <span className="block text-xs text-slate-500 truncate">{u.email}</span>
                                </span>
                                {extra > 0 && (
                                  <span
                                    className="shrink-0 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px] font-bold"
                                    title={`${extra} extra permission${extra === 1 ? "" : "s"} beyond the role`}
                                  >
                                    +{extra}
                                  </span>
                                )}
                                {suspended && <span className="shrink-0 text-[10px] font-bold uppercase text-slate-500">{u.status}</span>}
                              </button>
                            </li>
                          );
                        })
                      )}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>

      {/* ---- The selected role or user ------------------------------------- */}
      {!selectedRole && !userMode ? (
        <Card>
          <CardContent className="p-8 text-center text-slate-500">No roles found.</CardContent>
        </Card>
      ) : (
        <Card className="lg:h-full flex flex-col min-w-0">
          <CardContent
            className="p-0 flex flex-col flex-1 min-h-0"
            role="region"
            aria-label={userMode ? `${displayName(selectedUser)} access` : `${selectedRole.name} permissions`}
          >
            {/* Header */}
            {userMode ? (
              <header className="shrink-0 flex flex-wrap items-center gap-3.5 px-6 py-4 border-b border-slate-100">
                <Avatar name={displayName(selectedUser)} size={46} />
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-lg font-bold text-slate-900">{displayName(selectedUser)}</h3>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-slate-200 bg-slate-100 text-[11px] font-semibold text-slate-600">
                      <UserCog size={12} /> User access
                    </span>
                  </div>
                  <p className="flex items-center gap-1.5 text-sm text-slate-500 mt-0.5"><Mail size={13} /> {selectedUser.email}</p>
                </div>
                {selectedRole && (
                  <Button size="sm" variant="outline" onClick={() => select({ type: "role", id: selectedRole._id })}>
                    <ArrowLeft size={13} className="mr-1.5" /> Role: {selectedRole.name}
                  </Button>
                )}
              </header>
            ) : (
              <header className="shrink-0 flex flex-wrap items-center gap-3.5 px-6 py-4 border-b border-slate-100">
                <Avatar name={selectedRole.name} size={46} />
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-lg font-bold text-slate-900">{selectedRole.name}</h3>
                    <RoleBadge role={selectedRole} />
                  </div>
                  <p className="text-sm text-slate-500 mt-0.5">{selectedRole.description || "No description yet."}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {mayEditRole && (
                    <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                      <Pencil size={13} className="mr-1.5" /> Edit Role
                    </Button>
                  )}
                  {!selectedRole.isSystem && mayDeleteRole && (
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(selectedRole)} aria-label={`Delete ${selectedRole.name}`}>
                      <Trash2 size={15} className="text-error-600" />
                    </Button>
                  )}
                </div>
              </header>
            )}

            {/* Explainer for the current mode */}
            <div className="shrink-0 px-6 pt-4 flex flex-col gap-2">
              {fullAccess ? (
                <Notice tone="amber" icon={ShieldCheck}>
                  {userMode ? "This account's role has" : "This role has"} full access to every module of both panels, including
                  modules added later. It cannot be narrowed here.
                </Notice>
              ) : userMode ? (
                <Notice tone="slate" icon={Sparkles}>
                  {selectedRole
                    ? <>Blue ticks come from the <b>{selectedRole.name}</b> role and are changed on the role. Tick any other box to give <b>{displayName(selectedUser)}</b> extra access in either panel. Extra access only adds to the role.</>
                    : <>This account&apos;s role ({selectedUser.role}) has no saved permissions. Ticks here are extra access for this account only.</>}
                </Notice>
              ) : (
                <Notice tone="slate" icon={Users}>
                  Changes apply to all {memberCount(selectedRole)} {memberCount(selectedRole) === 1 ? "user" : "users"} on this role, in both the ERP and the Customer Portal.
                </Notice>
              )}
              {selectedRole?.portalOnly && (
                <Notice tone="sky" icon={Store}>
                  Customer-only role: only the Customer Portal module applies. Everything else is locked.
                </Notice>
              )}
            </div>

            {/* Toolbar */}
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 px-6 py-3">
              <div role="tablist" aria-label="Panel" className="inline-flex p-1 rounded-xl bg-slate-100 border border-slate-200">
                {FILTERS.map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    role="tab"
                    aria-selected={filter === f.key}
                    onClick={() => setFilter(f.key)}
                    className={`px-4 py-1.5 text-[13px] font-semibold rounded-lg transition-colors ${
                      filter === f.key ? "bg-white text-primary-700 shadow-sm" : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-4">
                {userMode && !fullAccess && (
                  <span className="flex items-center gap-4 text-[13px] text-slate-600">
                    <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-primary-600" /> From role</span>
                    <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-emerald-600" /> Extra for this user</span>
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setExpanded(allOpen ? new Set() : new Set(allModuleKeys))}
                  className="text-[13px] font-semibold text-slate-600 hover:text-primary-700"
                >
                  {allOpen ? "Collapse all" : "Expand all"}
                </button>
                {!userMode && !readOnly && roles.length > 1 && (
                  <label className="flex items-center gap-1.5 text-[13px] font-semibold text-primary-700">
                    <Copy size={14} />
                    <span className="sr-only sm:not-sr-only">Copy from</span>
                    <select
                      value=""
                      onChange={(e) => { copyFrom(e.target.value); e.target.value = ""; }}
                      aria-label="Copy permissions from another role"
                      className="text-[13px] text-slate-700 bg-white border border-slate-300 rounded-lg px-2 py-1.5 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500"
                    >
                      <option value="">Choose role…</option>
                      {roles.filter((r) => r._id !== selectedRole._id).map((r) => (
                        <option key={r._id} value={r._id}>{r.name}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            </div>

            {/* Matrix */}
            {/* The one scrolling area on the right; its column headings stay pinned. */}
            <div ref={matrixRef} className={`border-t border-slate-200 overflow-x-auto lg:flex-1 lg:min-h-0 ${paneScroll}`}>

              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 z-20 bg-slate-50 shadow-[0_1px_0_0_rgb(226_232_240)]">
                  <tr>
                    <th className="px-6 py-3 text-xs font-semibold text-slate-600">Module / Sub-module</th>
                    {actions.map((a) => (
                      <th key={a} className="px-2 py-3 w-20 text-center text-xs font-semibold text-slate-600">
                        {ACTION_LABELS[a] || a}
                      </th>
                    ))}
                  </tr>
                </thead>
                {sections.map((section) => (
                  <tbody key={section.key} className="divide-y divide-slate-100">
                    <tr className="bg-white">
                      <td colSpan={actions.length + 1} className="px-6 pt-5 pb-2.5">
                        <span className="flex items-center gap-2.5">
                          <span className={`px-2.5 py-1 rounded-lg border text-xs font-bold ${SECTION_TONE[section.key]}`}>
                            {section.label}
                          </span>
                          {changes[section.key] > 0 && (
                            <span className="text-xs font-semibold text-amber-600">
                              {changes[section.key]} unsaved
                            </span>
                          )}
                        </span>
                      </td>
                    </tr>
                    {section.modules.map((mod) => (
                      <ModuleRows
                        key={mod.key}
                        mod={mod}
                        sectionKey={section.key}
                        actions={actions}
                        open={expanded.has(mod.key)}
                        onToggleOpen={() => toggleExpanded(mod.key)}
                        muted={!!selectedRole?.portalOnly && mod.key !== "customer_portal"}
                        moduleState={moduleState}
                        moduleHasOpenCells={(a) => openCells(mod, a).length > 0}
                        toggleModuleAction={toggleModuleAction}
                        stateOf={stateOf}
                        toggle={toggleOne}
                        toggleRow={toggleRow}
                        readOnly={readOnly}
                        userMode={userMode}
                      />
                    ))}
                  </tbody>
                ))}
              </table>
            </div>

            {/* Outside the scrolling table, so Save is always visible. */}
            <footer className="shrink-0 flex flex-wrap items-center justify-end gap-2 px-6 py-3.5 border-t border-slate-200 bg-slate-50">
              {dirty && (
                <span className="mr-auto text-[13px] font-semibold text-amber-600">
                  Unsaved changes{changeSummary ? `: ${changeSummary}` : ""}
                </span>
              )}
              <Button size="sm" variant="outline" onClick={() => setDraft(saved)} disabled={!dirty || saving}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={handleSave} disabled={saving || !dirty || readOnly}>
                {saving ? <Loader2 className="animate-spin mr-2" size={15} /> : <Save size={15} className="mr-2" />}
                {saving ? "Saving..." : userMode ? "Save user access" : "Save role"}
              </Button>
            </footer>
          </CardContent>
        </Card>
      )}

      {editing && selectedRole && (
        <EditRoleModal
          role={selectedRole}
          onClose={() => setEditing(false)}
          onSave={async (updates) => {
            const res = await updateRole(selectedRole._id, updates);
            if (!res.success) {
              toast.error(res.error);
              return false;
            }
            toast.success("Role updated.");
            setEditing(false);
            return true;
          }}
        />
      )}

      <ConfirmationDialog
        isOpen={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        onConfirm={handleDelete}
        title="Delete role"
        description={`Delete "${confirmDelete?.name}"? This cannot be undone. A role still assigned to any account cannot be deleted.`}
        confirmText="Delete"
        variant="danger"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------

const NOTICE_TONES = {
  amber: "bg-amber-50 border-amber-200 text-amber-800",
  sky: "bg-sky-50 border-sky-200 text-sky-800",
  slate: "bg-slate-50 border-slate-200 text-slate-600",
};

function Notice({ tone, icon: Icon, children }) {
  return (
    <div className={`flex items-start gap-3 px-4 py-3 rounded-xl border ${NOTICE_TONES[tone]}`}>
      <Icon size={17} className="mt-0.5 shrink-0" />
      <p className="text-[13px] leading-relaxed">{children}</p>
    </div>
  );
}

function ModuleRows({
  mod, sectionKey, actions, open, onToggleOpen, muted,
  moduleState, moduleHasOpenCells, toggleModuleAction, stateOf, toggle, toggleRow, readOnly, userMode,
}) {
  const dim = muted ? "opacity-50" : "";
  return (
    <>
      <tr className={`bg-slate-50 hover:bg-slate-100 transition-colors ${dim}`}>
        <td className="px-6 py-3">
          <button type="button" onClick={onToggleOpen} aria-expanded={open} className="flex items-center gap-2 text-left">
            <span className="text-slate-500">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
            <span className="text-sm font-bold text-slate-900">{mod.label}</span>
            <span className="text-xs text-slate-500">({mod.submodules.length})</span>
          </button>
          {mod.description && <p className="ml-6 mt-0.5 text-xs text-slate-500 line-clamp-1">{mod.description}</p>}
        </td>
        {actions.map((a) => {
          const state = moduleState(mod, a);
          if (state === "none") return <td key={a} className="px-2 py-3 text-center text-slate-300 select-none">&mdash;</td>;
          return (
            <td key={a} className="px-2 py-3 text-center">
              <TriCheckbox
                state={state}
                onChange={() => toggleModuleAction(mod, a)}
                disabled={readOnly || !moduleHasOpenCells(a)}
                title={`${ACTION_LABELS[a] || a} across all of ${mod.label}`}
              />
            </td>
          );
        })}
      </tr>

      {open && mod.submodules.map((sub) => {
        const only = sectionKey === "both" ? subPortals(mod, sub) : null;
        return (
          <tr key={sub.key} className={`hover:bg-slate-50 transition-colors ${dim}`}>
            <td className="px-6 py-2.5">
              <span className="ml-6 inline-flex flex-wrap items-center gap-2">
                {readOnly ? (
                  <span className="text-sm text-slate-700">{sub.label}</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => toggleRow(mod.key, sub)}
                    title="Tick or clear this whole row"
                    className="text-left text-sm text-slate-700 hover:text-primary-700"
                  >
                    {sub.label}
                  </button>
                )}
                {!sub.path && (
                  <span className="px-1.5 py-0.5 rounded bg-slate-100 text-[10px] font-semibold uppercase tracking-wide text-slate-500">Capability</span>
                )}
                {only && only.length === 1 && (
                  <span className={`px-1.5 py-0.5 rounded border text-[11px] font-semibold ${SECTION_TONE[only[0]]}`}>
                    {PORTAL_LABELS[only[0]]} only
                  </span>
                )}
              </span>
            </td>
            {actions.map((a) => {
              if (!sub.actions.includes(a)) {
                return <td key={a} className="px-2 py-2.5 text-center text-slate-300 select-none">&mdash;</td>;
              }
              const s = stateOf(mod.key, sub.key, a);
              const accent = userMode && s.source === "extra" ? "accent-emerald-600" : "accent-primary-600";
              return (
                <td key={a} className="px-2 py-2.5 text-center">
                  <span
                    className={`relative inline-flex items-center justify-center p-0.5 rounded ${s.changed ? "ring-2 ring-amber-400" : ""}`}
                    title={s.reason ?? undefined}
                  >
                    <input
                      type="checkbox"
                      checked={s.checked}
                      onChange={() => toggle(mod.key, sub.key, a)}
                      disabled={readOnly || s.locked}
                      aria-label={`${ACTION_LABELS[a] || a} — ${mod.label} / ${sub.label}`}
                      data-source={s.source ?? undefined}
                      data-changed={s.changed ? "true" : undefined}
                      className={`w-[18px] h-[18px] ${accent} cursor-pointer disabled:cursor-default`}
                    />
                    {s.locked && !readOnly && !(userMode && s.source === "role") && (
                      <Lock size={9} className="absolute -right-2.5 text-slate-300" aria-hidden="true" />
                    )}
                  </span>
                </td>
              );
            })}
          </tr>
        );
      })}
    </>
  );
}

/** Rename a role and describe it. A built-in role's name is fixed; the server refuses it anyway. */
function EditRoleModal({ role, onClose, onSave }) {
  const [name, setName] = useState(role.name);
  const [description, setDescription] = useState(role.description || "");
  const [saving, setSaving] = useState(false);
  const changed = name.trim() !== role.name || description !== (role.description || "");

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    const updates = { description };
    if (!role.isSystem && name.trim() !== role.name) updates.name = name.trim();
    await onSave(updates);
    setSaving(false);
  };

  return (
    <Modal isOpen onClose={onClose} title={`Edit ${role.name}`} size="md">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Input
          label="Role name"
          aria-label="Role name"
          value={name}
          maxLength={60}
          disabled={role.isSystem}
          onChange={(e) => setName(e.target.value)}
          helperText={role.isSystem ? "Built-in roles cannot be renamed. Their permissions can be changed freely." : undefined}
        />
        <div className="w-full flex flex-col gap-1.5">
          <label htmlFor="role-description" className="text-xs font-semibold text-slate-700 select-none">Description</label>
          <textarea
            id="role-description"
            rows={3}
            maxLength={280}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What this role is for, e.g. Can manage sales and view reports."
            className="w-full px-3 py-2 text-sm bg-white border rounded-lg shadow-sm outline-none transition-all border-slate-300 placeholder-slate-400 text-slate-900 focus:border-primary-500 focus:ring-1 focus:ring-primary-500 resize-y leading-relaxed"
          />
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" size="sm" variant="primary" loading={saving} disabled={!changed}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}

export default AccessControlPanel;
