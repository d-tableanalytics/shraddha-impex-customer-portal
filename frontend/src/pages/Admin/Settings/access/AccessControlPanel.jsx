import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, ShieldCheck, Search, ChevronRight, UserPlus, Users, Store, Info, X, KeyRound, Shield, Trash2, Plus } from "lucide-react";
import toast from "react-hot-toast";

import { useAdminStore } from "../../../../store/adminStore";
import { useUserStore } from "../../../../store/userStore";
import { Card, CardContent } from "../../../../components/ui/Card";
import { Button } from "../../../../components/ui/Button";
import { canAction, canManageRoles, canManageAllUsers, assignableRolesFor } from "../../../../utils/permissions";
import { isCustomerOnlyUser, roleOfUser, userAccessMap, hasAnyAccess } from "./accessMatrix";
import { Avatar, NoAccessPill, RoleSelect, displayName, isDeletableRole } from "./accessUi";
import { UserPermissionEditor } from "./UserPermissionEditor";

/**
 * User Permissions - ONE page for BOTH panels (identical in both repositories).
 *
 * Permissions are set per USER. The Employee Portal and the Customer Portal
 * share one database, so the same accounts are configured from either panel:
 *
 *   left   every account (Staff / Customers), searchable.
 *   right  the chosen account's permission table for both panels. Tick to give,
 *          untick to take away; Save stores exactly what is ticked as that
 *          account's own permissions (PUT /users/:id/permissions).
 *
 * The role is a job title. A full-access role (Super Admin / Admin) always has
 * everything and is shown locked.
 */

const KIND_TABS = [
  { key: "staff", label: "Staff", icon: Users },
  { key: "customer", label: "Customers", icon: Store },
];

export function AccessControlPanel() {
  const {
    roles, users, accessRegistry: registry, accessLoading, accessError, accessUsersError,
    fetchAccessControl, createUser, createRole, deleteRole,
  } = useAdminStore();
  const me = useUserStore((s) => s.user);

  const [selectedId, setSelectedId] = useState(null);
  const [kind, setKind] = useState("staff");
  const [search, setSearch] = useState("");
  const [view, setView] = useState("list");
  const [showAdd, setShowAdd] = useState(false);
  const [showRoles, setShowRoles] = useState(false);
  /** Bumped to re-mount the editor, which drops unsaved ticks. */
  const [resetKey, setResetKey] = useState(0);
  const dirtyRef = useRef(false);
  const onDirtyChange = useCallback((d) => { dirtyRef.current = d; }, []);

  const allowed = canManageRoles(me);
  const mayEditUser = canManageAllUsers(me) && canAction(me, "administration", "users", "edit");
  const mayAddUser = canManageAllUsers(me) && canAction(me, "administration", "users", "create");
  const mayCreateRole = canAction(me, "administration", "roles", "create");
  const mayDeleteRole = canAction(me, "administration", "roles", "delete");

  const addRole = async (name) => {
    const res = await createRole({ name, description: "", grants: [], scope: "all" });
    if (!res.success) { toast.error(res.error); return null; }
    toast.success(`Role "${res.role.name}" added`);
    return res.role.name;
  };
  /** Resolves to true once the role is gone. The server refuses built-ins and roles still in use. */
  const removeRole = async (name) => {
    const role = roles.find((r) => r.name === name);
    if (!isDeletableRole(role)) { toast.error(`"${name}" is a built-in role and cannot be deleted.`); return false; }
    const res = await deleteRole(role._id);
    if (!res.success) { toast.error(res.error || "Failed to delete role"); return false; }
    toast.success(`Role "${name}" deleted`);
    return true;
  };

  useEffect(() => {
    if (allowed) fetchAccessControl();
  }, [allowed, fetchAccessControl]);

  const rules = useMemo(() => registry?.rules ?? {}, [registry]);
  const roleFor = useCallback((u) => roleOfUser(u, roles), [roles]);
  const kindOf = useCallback((u) => (isCustomerOnlyUser(u, roleFor(u)) ? "customer" : "staff"), [roleFor]);

  const q = search.trim().toLowerCase();
  const listed = useMemo(() => (users || [])
    .filter((u) => kindOf(u) === kind)
    .filter((u) => !q || [displayName(u), u.email, u.company, u.customerName].some((v) => String(v || "").toLowerCase().includes(q)))
    .sort((a, b) => displayName(a).localeCompare(displayName(b))), [users, kind, q, kindOf]);

  // Open the first account once the list is in.
  useEffect(() => {
    if (selectedId || !users?.length) return;
    const first = (users || []).filter((u) => kindOf(u) === "staff").sort((a, b) => displayName(a).localeCompare(displayName(b)))[0];
    if (first) setSelectedId(first._id);
  }, [users, selectedId, kindOf]);

  const selected = (users || []).find((u) => u._id === selectedId) || null;

  /**
   * Scrolling, on a large screen: the page scrolls first (the heading moves
   * away until the panes meet the top bar), then the list and the table scroll
   * inside themselves.
   */
  const gridRef = useRef(null);
  const [panesLocked, setPanesLocked] = useState(true);
  const hasRegistry = !!registry;
  useEffect(() => {
    let scroller = gridRef.current?.parentElement || null;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) return undefined;
    const update = () => setPanesLocked(scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2);
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      scroller.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [hasRegistry]);
  const paneScroll = panesLocked ? "lg:overflow-y-auto" : "lg:overflow-y-hidden";

  /** Ask before throwing away unsaved ticks. Returns false if the admin stayed. */
  const confirmLeave = () => {
    if (!dirtyRef.current || !selected) return true;
    return window.confirm(`You have unsaved changes for ${displayName(selected)}. Discard them?`);
  };
  const openUser = (id) => {
    if (id === selectedId) { setView("detail"); return; }
    if (!confirmLeave()) return;
    dirtyRef.current = false;
    setSelectedId(id);
    setView("detail");
  };
  const backToList = () => {
    if (!confirmLeave()) return;
    if (dirtyRef.current) setResetKey((k) => k + 1);
    dirtyRef.current = false;
    setView("list");
  };

  if (!allowed) {
    return (
      <Card>
        <CardContent className="p-10 text-center">
          <ShieldCheck className="mx-auto mb-3 text-slate-300" size={32} />
          <p className="text-sm font-semibold text-slate-700">You do not have permission to manage permissions.</p>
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
  if (!registry || (accessLoading && !(users || []).length)) {
    return (
      <div className="flex justify-center p-12" role="status" aria-label="Loading user permissions">
        <Loader2 className="animate-spin text-slate-400" size={32} />
      </div>
    );
  }

  const customRoles = roles.filter((r) => !r.isSystem).map((r) => r.name);
  const staffRoleOptions = assignableRolesFor(me, customRoles).filter((r) => r !== "Customer");

  const handleCreated = (u) => {
    setShowAdd(false);
    setKind("staff");
    setSearch("");
    dirtyRef.current = false;
    if (u?._id) { setSelectedId(u._id); setView("detail"); }
    toast.success(`${displayName(u)} created — now tick what they can access`);
  };

  return (
    <div className="ua-page" data-view={view}>
      <div
        ref={gridRef}
        className="grid grid-cols-1 lg:grid-cols-[310px_1fr] lg:grid-rows-[minmax(0,1fr)] gap-5 lg:h-[calc(100vh-6rem)] lg:min-h-[520px]"
      >
        {/* ---- Users ------------------------------------------------------- */}
        <Card className="ua-list-pane flex flex-col min-h-0 overflow-hidden">
          <CardContent className="p-0 flex flex-col min-h-0 flex-1">
            <div className="px-4 pt-4 pb-3 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-[15px] font-bold leading-tight text-slate-900">Users</h3>
                <p className="text-xs text-slate-500 mt-0.5">Pick someone to edit</p>
              </div>
              <div className="flex items-center gap-1.5">
                {(mayCreateRole || mayDeleteRole) && (
                  <button
                    type="button"
                    onClick={() => setShowRoles(true)}
                    title="Manage roles"
                    aria-label="Manage roles"
                    className="inline-flex items-center justify-center w-8 h-8 border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 hover:text-primary-700 rounded-lg"
                  >
                    <KeyRound size={16} />
                  </button>
                )}
                {mayAddUser && (
                  <button
                    type="button"
                    onClick={() => setShowAdd(true)}
                    className="inline-flex items-center gap-1.5 bg-primary-600 hover:bg-primary-700 text-white rounded-lg px-3 py-1.5 text-[13px] font-semibold whitespace-nowrap"
                  >
                    <UserPlus size={16} /> Add User
                  </button>
                )}
              </div>
            </div>
            <div className="px-4 pb-2.5">
              <div className="relative">
                <Search size={15} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search name, email or company..."
                  aria-label="Search users"
                  className="w-full pl-8 pr-3 py-1.5 text-[13px] bg-white border border-slate-200 rounded-lg outline-none focus:border-primary-400 focus:ring-2 focus:ring-primary-500/20 text-slate-800 placeholder:text-slate-400"
                />
              </div>
            </div>
            <div className="px-4 pb-3 border-b border-slate-100">
              <div role="tablist" aria-label="Account type" className="flex gap-1 bg-slate-100 rounded-lg p-1 text-[13px] font-semibold text-slate-600">
                {KIND_TABS.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={kind === t.key}
                    onClick={() => setKind(t.key)}
                    className={`flex-1 py-1 rounded-md inline-flex items-center justify-center gap-1.5 transition-colors ${kind === t.key ? "bg-white text-primary-700 shadow-sm" : "hover:text-slate-900"}`}
                  >
                    <t.icon size={15} /> {t.label}
                  </button>
                ))}
              </div>
            </div>
            {accessUsersError && (
              <p className="px-4 py-2 text-xs text-slate-500 border-b border-slate-100">Users are unavailable: {accessUsersError}</p>
            )}
            <ul className={`flex-1 min-h-0 p-2 flex flex-col gap-0.5 ua-scroll ${paneScroll}`} aria-label="Users">
              {listed.length === 0 && <li className="px-3 py-8 text-center text-sm text-slate-400">No users match</li>}
              {listed.map((u) => {
                const active = u._id === selectedId;
                const noAccess = !hasAnyAccess(userAccessMap(u, roleFor(u), rules, registry));
                const suspended = (u.status || "Active") !== "Active";
                return (
                  <li key={u._id}>
                    <button
                      type="button"
                      onClick={() => openUser(u._id)}
                      aria-current={active ? "true" : undefined}
                      className={`ua-user-row${active ? " is-active bg-primary-50" : " hover:bg-slate-50"} w-full flex items-center gap-3 px-3 py-2 rounded-lg text-left transition-colors ${suspended ? "opacity-60" : ""}`}
                    >
                      <Avatar name={displayName(u)} size={36} />
                      <span className="min-w-0 flex-1">
                        <span className={`block font-semibold text-sm truncate ${active ? "text-primary-700" : "text-slate-900"}`}>{displayName(u)}</span>
                        <span className="block mt-0.5 text-xs text-slate-500 truncate">{kind === "customer" && u.company ? `${u.company} · ${u.email}` : u.email}</span>
                      </span>
                      {noAccess && <NoAccessPill />}
                      <ChevronRight size={16} className="shrink-0 text-slate-300" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>

        {/* ---- The chosen user's permissions ------------------------------- */}
        <Card className="ua-editor-pane flex flex-col min-h-0 min-w-0 h-[calc(100dvh-7rem)] min-h-[440px] lg:h-auto overflow-hidden">
          <CardContent className="p-0 flex flex-col flex-1 min-h-0">
            {selected ? (
              <UserPermissionEditor
                key={`${selected._id}:${resetKey}`}
                user={selected}
                role={roleFor(selected)}
                registry={registry}
                users={users}
                roles={roles}
                readOnly={!mayEditUser}
                onBack={backToList}
                onDirtyChange={onDirtyChange}
              />
            ) : (
              <div className="flex-1 flex items-center justify-center text-slate-400 text-sm p-10">Select a user</div>
            )}
          </CardContent>
        </Card>
      </div>

      {showAdd && (
        <AddStaffUserModal
          roleOptions={staffRoleOptions}
          isDeletable={(name) => isDeletableRole(roles.find((r) => r.name === name))}
          onAddRole={mayCreateRole ? addRole : null}
          onDeleteRole={mayDeleteRole ? removeRole : null}
          createUser={createUser}
          onClose={() => setShowAdd(false)}
          onCreated={handleCreated}
        />
      )}
      {showRoles && (
        <ManageRolesModal
          roles={roles}
          users={users}
          onAddRole={mayCreateRole ? addRole : null}
          onDeleteRole={mayDeleteRole ? removeRole : null}
          onClose={() => setShowRoles(false)}
        />
      )}
    </div>
  );
}

/** Add User (staff) - same fields as Internal User Management's form. */
function AddStaffUserModal({ roleOptions, isDeletable, onAddRole, onDeleteRole, createUser, onClose, onCreated }) {
  const [form, setForm] = useState({ user: "", company: "", email: "", password: "", role: roleOptions[0] || "", status: "Active" });
  const [extraRoles, setExtraRoles] = useState([]);
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const names = [...new Set([...roleOptions, ...extraRoles])];
  const options = names.map((r) => ({ value: r, label: r, deletable: isDeletable(r) }));

  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async (e) => {
    e.preventDefault();
    if (!form.email || !form.password) { toast.error("Email and password are required"); return; }
    if (!form.role) { toast.error("Choose a role"); return; }
    setSaving(true);
    const res = await createUser({ ...form });
    setSaving(false);
    if (!res.success) { toast.error(res.error || "Failed to create user"); return; }
    onCreated(res.user);
  };

  const field = "w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg outline-none focus:border-primary-400 focus:ring-2 focus:ring-primary-500/20 text-slate-800 placeholder:text-slate-400";
  const label = "block text-xs font-semibold text-slate-700 mb-1.5";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/40 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form onSubmit={submit} role="dialog" aria-modal="true" aria-label="Add User" className="bg-white rounded-xl shadow-2xl w-full max-w-lg max-h-[calc(100dvh-1.5rem)] overflow-y-auto">
        <div className="sticky top-0 z-10 bg-white flex items-center justify-between px-5 sm:px-6 py-4 border-b border-slate-100">
          <h3 className="text-base font-semibold text-slate-900">Add User</h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700" aria-label="Close"><X size={18} /></button>
        </div>
        <div className="px-5 sm:px-6 py-5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-4">
          <div><label className={label} htmlFor="ua-add-name">Name</label><input id="ua-add-name" autoFocus value={form.user} onChange={set("user")} className={field} placeholder="Full name" /></div>
          <div><label className={label} htmlFor="ua-add-company">Company</label><input id="ua-add-company" value={form.company} onChange={set("company")} className={field} placeholder="Company name" /></div>
          <div className="sm:col-span-2"><label className={label} htmlFor="ua-add-email">Email *</label><input id="ua-add-email" type="email" required value={form.email} onChange={set("email")} className={field} placeholder="name@shraddhaimpex.net" /></div>
          <div className="sm:col-span-2"><label className={label} htmlFor="ua-add-password">Password *</label><input id="ua-add-password" type="text" required value={form.password} onChange={set("password")} className={field} placeholder="Initial password" /></div>
          <div>
            <span className={label}>Role</span>
            <RoleSelect
              value={form.role}
              options={options}
              onChange={(role) => setForm((f) => ({ ...f, role }))}
              onAddRole={onAddRole ? async (name) => {
                const v = await onAddRole(name);
                if (v) setExtraRoles((r) => [...r, v]);
                return v;
              } : null}
              onDeleteRole={onDeleteRole ? async (name) => {
                const ok = await onDeleteRole(name);
                if (ok) {
                  setExtraRoles((r) => r.filter((x) => x !== name));
                  setForm((f) => (f.role === name ? { ...f, role: names.find((x) => x !== name) || "" } : f));
                }
                return ok;
              } : null}
            />
          </div>
          <div>
            <label className={label} htmlFor="ua-add-status">Status</label>
            <select id="ua-add-status" value={form.status} onChange={set("status")} className={field}>
              <option value="Active">Active</option>
              <option value="Inactive">Inactive</option>
              <option value="Suspended">Suspended</option>
            </select>
          </div>
          <div className="sm:col-span-2 flex gap-2 items-start rounded-lg bg-blue-50 border border-blue-100 px-3 py-2.5 text-[12.5px] text-blue-800">
            <Info size={16} className="mt-0.5 shrink-0" />
            <span>Permissions are set for each user. After you create the user, their permission table opens: tick what they can access, or copy it from another user.</span>
          </div>
        </div>
        <div className="sticky bottom-0 bg-white flex justify-end gap-2 px-5 sm:px-6 py-4 border-t border-slate-100">
          <button type="button" onClick={onClose} className="border border-slate-200 bg-white hover:bg-slate-50 rounded-lg px-3 py-1.5 text-[13px] font-medium text-slate-700">Cancel</button>
          <button type="submit" disabled={saving} className="bg-primary-600 hover:bg-primary-700 text-white rounded-lg px-3.5 py-1.5 text-[13px] font-semibold disabled:opacity-50">
            {saving ? "Creating..." : "Create User"}
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * Manage roles: every role, how many accounts hold it, and a bin on the ones
 * an admin created. A role still held by accounts cannot be deleted (the
 * server refuses it too) - move those accounts first.
 */
function ManageRolesModal({ roles, users, onAddRole, onDeleteRole, onClose }) {
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const countOf = (roleName) => (users || []).filter((u) => u.role === roleName).length;
  const byName = (a, b) => a.name.localeCompare(b.name);
  const custom = (roles || []).filter(isDeletableRole).sort(byName);
  const builtIn = (roles || []).filter((r) => !isDeletableRole(r)).sort(byName);

  const submitAdd = async (e) => {
    e.preventDefault();
    const clean = name.trim().replace(/\s+/g, " ");
    if (!clean) return;
    if ((roles || []).some((r) => r.name.toLowerCase() === clean.toLowerCase())) { toast.error(`"${clean}" already exists`); return; }
    setAdding(true);
    const v = await onAddRole(clean);
    setAdding(false);
    if (v) setName("");
  };
  const doDelete = async (roleName) => {
    setDeleting(true);
    const ok = await onDeleteRole(roleName);
    setDeleting(false);
    if (ok) setConfirming(null);
  };

  const row = "flex items-center gap-3 px-3 py-2 rounded-lg";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/40 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="Manage roles" className="bg-white rounded-xl shadow-2xl w-full max-w-md max-h-[calc(100dvh-1.5rem)] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Manage roles</h3>
            <p className="text-xs text-slate-500 mt-0.5">Add a role, or delete one nobody uses.</p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700" aria-label="Close"><X size={18} /></button>
        </div>

        {onAddRole && (
          <form onSubmit={submitAdd} className="flex items-center gap-2 px-5 py-3 border-b border-slate-100">
            <input
              type="text"
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="New role name"
              aria-label="New role name"
              className="flex-1 min-w-0 px-3 py-1.5 text-sm bg-white border border-slate-200 rounded-lg outline-none focus:border-primary-400 focus:ring-2 focus:ring-primary-500/20 text-slate-800 placeholder:text-slate-400"
            />
            <button type="submit" disabled={adding || !name.trim()} className="inline-flex items-center gap-1 bg-primary-600 hover:bg-primary-700 text-white rounded-lg px-3 py-1.5 text-[13px] font-semibold disabled:opacity-50">
              <Plus size={15} /> {adding ? "Adding..." : "Add"}
            </button>
          </form>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto ua-scroll px-2 py-2">
          <p className="px-3 pt-1 pb-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">Custom roles</p>
          {custom.length === 0 && <p className="px-3 py-3 text-sm text-slate-400">No custom roles yet.</p>}
          <ul className="flex flex-col gap-0.5" aria-label="Custom roles">
            {custom.map((r) => {
              const n = countOf(r.name);
              if (confirming === r.name) {
                return (
                  <li key={r._id} className={`${row} bg-red-50 text-sm text-red-900`} role="alertdialog" aria-label={`Delete role ${r.name}?`}>
                    <span className="flex-1 min-w-0 truncate">Delete <b>{r.name}</b>?</span>
                    <button type="button" onClick={() => setConfirming(null)} className="border border-slate-200 bg-white hover:bg-slate-50 rounded-md px-2.5 py-1 text-[12.5px] font-semibold text-slate-600">Cancel</button>
                    <button type="button" autoFocus disabled={deleting} onClick={() => doDelete(r.name)} className="bg-red-600 hover:bg-red-700 text-white rounded-md px-2.5 py-1 text-[12.5px] font-semibold disabled:opacity-60">
                      {deleting ? "..." : "Delete"}
                    </button>
                  </li>
                );
              }
              return (
                <li key={r._id} className={`${row} hover:bg-slate-50`}>
                  <Shield size={15} className="shrink-0 text-primary-600" />
                  <span className="flex-1 min-w-0 truncate text-sm font-medium text-slate-800">{r.name}</span>
                  <span className="shrink-0 text-xs text-slate-500">{n} {n === 1 ? "user" : "users"}</span>
                  {onDeleteRole && (
                    <button
                      type="button"
                      onClick={() => setConfirming(r.name)}
                      disabled={n > 0}
                      title={n > 0 ? `${n} account(s) still use "${r.name}". Move them to another role first.` : `Delete role "${r.name}"`}
                      aria-label={`Delete role ${r.name}`}
                      className="shrink-0 inline-flex items-center justify-center w-7 h-7 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-slate-400 disabled:cursor-not-allowed"
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>

          {builtIn.length > 0 && (
            <>
              <p className="px-3 pt-4 pb-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">Built-in roles (cannot be deleted)</p>
              <ul className="flex flex-col gap-0.5" aria-label="Built-in roles">
                {builtIn.map((r) => {
                  const n = countOf(r.name);
                  return (
                    <li key={r._id || r.name} className={`${row} text-slate-500`}>
                      <Shield size={15} className="shrink-0 text-slate-300" />
                      <span className="flex-1 min-w-0 truncate text-sm">{r.name}</span>
                      <span className="shrink-0 text-xs">{n} {n === 1 ? "user" : "users"}</span>
                      <span className="w-7" aria-hidden="true" />
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>

        <div className="flex justify-end px-5 py-3 border-t border-slate-100">
          <button type="button" onClick={onClose} className="border border-slate-200 bg-white hover:bg-slate-50 rounded-lg px-3 py-1.5 text-[13px] font-medium text-slate-700">Done</button>
        </div>
      </div>
    </div>
  );
}

export default AccessControlPanel;
