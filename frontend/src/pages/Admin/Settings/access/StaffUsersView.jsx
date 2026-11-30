import { useEffect, useMemo, useState } from "react";
import { Search, X, Mail, Pencil, KeyRound, SlidersHorizontal, Eye, Users } from "lucide-react";

import { Card, CardContent } from "../../../../components/ui/Card";
import { Pagination } from "../../../../components/ui/Pagination";
import { usePagination } from "../../../../hooks/usePagination";
import { TableSkeleton } from "../../../../components/ui/TableSkeleton";
import { Avatar, RoleBadge, StatusChip, ViewPermissionsButton, TitleTile, RoleFilter, displayName } from "./accessUi";

/**
 * Internal User Management - the staff list (identical in both repositories).
 *
 * Header with search, a role filter and Add User; then the table (cards on a
 * phone): User, Role, Status, Permissions (View - read-only popup) and the
 * actions Edit, Password and Access (the per-user permission table).
 *
 * Presentational: the page keeps its own modals, rules and API calls and passes
 * them in.
 *
 * @param users      staff accounts, already filtered by the search box.
 * @param roleLabel  how a stored role name is shown on this screen.
 * @param actionsFor (u) => { edit, password, access } - which buttons a row offers.
 */
export function StaffUsersView({
  title = "Internal User Management", subtitle, infoButton, addButton,
  search, onSearch, users, loading, pageSize = 10, roleLabel = (r) => r,
  mayViewAccess, actionsFor, onView, onEdit, onPassword, onAccess,
}) {
  const [role, setRole] = useState("All");

  const roleOptions = useMemo(() => {
    const counts = new Map();
    for (const u of users) counts.set(u.role, (counts.get(u.role) || 0) + 1);
    const names = [...counts.keys()].sort((a, b) => roleLabel(a).localeCompare(roleLabel(b)));
    if (role !== "All" && !counts.has(role)) names.push(role);
    return [
      { value: "All", label: "All roles", count: users.length },
      ...names.map((r) => ({ value: r, label: roleLabel(r), count: counts.get(r) || 0 })),
    ];
  }, [users, role, roleLabel]);

  const shown = useMemo(() => (role === "All" ? users : users.filter((u) => u.role === role)), [users, role]);
  const { page, setPage, pageItems, total } = usePagination(shown, pageSize);
  useEffect(() => { setPage(1); }, [role, search, setPage]);

  const columns = mayViewAccess ? 5 : 4;

  const rowActions = (u, phone = false) => {
    const a = actionsFor(u) || {};
    const btn = phone
      ? "inline-flex items-center justify-center gap-1.5 border border-slate-200 bg-white hover:bg-slate-50 rounded-lg px-3 py-1.5 text-[13px] font-medium text-slate-700"
      : "ua-act-btn";
    return (
      <>
        {phone && mayViewAccess && (
          <button type="button" onClick={() => onView(u)} className={`${btn} !text-primary-700 !border-primary-200 !bg-primary-50`}>
            <Eye size={14} /> Permissions
          </button>
        )}
        {phone && a.access && (
          <button type="button" onClick={() => onAccess(u)} className={btn}><SlidersHorizontal size={14} /> Access</button>
        )}
        {a.edit && <button type="button" onClick={() => onEdit(u)} className={btn}><Pencil size={14} /> Edit</button>}
        {a.password && (
          <button type="button" onClick={() => onPassword(u)} className={btn} title="Reset password"><KeyRound size={14} /> Password</button>
        )}
        {!phone && a.access && (
          <button
            type="button"
            onClick={() => onAccess(u)}
            title="Change what this user can access"
            className="ml-1 inline-flex items-center gap-1.5 border border-slate-200 bg-white hover:bg-slate-50 rounded-lg px-3 py-1.5 text-[13px] font-medium text-slate-700"
          >
            <SlidersHorizontal size={14} /> Access
          </button>
        )}
      </>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <TitleTile icon={Users} />
            <div className="flex items-center gap-1.5">
              <h2 className="text-xl font-bold text-slate-900">{title}</h2>
              {infoButton}
            </div>
          </div>
          {subtitle && <p className="text-sm text-slate-500 mt-1">{subtitle}</p>}
        </div>
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-3 w-full sm:w-auto">
          <div className="relative basis-full sm:basis-auto min-w-0">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={(e) => onSearch(e.target.value)}
              placeholder="Search name or email"
              aria-label="Search users"
              className="w-full sm:w-56 2xl:w-72 border border-slate-200 rounded-lg pl-9 pr-8 py-2 text-sm bg-white text-slate-800 outline-none focus:border-primary-400 focus:ring-2 focus:ring-primary-500/20"
            />
            {search && (
              <button type="button" onClick={() => onSearch("")} aria-label="Clear search" className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                <X size={14} />
              </button>
            )}
          </div>
          <div className="flex-1 sm:flex-none sm:w-48 2xl:w-52 min-w-0">
            <RoleFilter value={role} options={roleOptions} onChange={setRole} />
          </div>
          {addButton}
        </div>
      </div>

      {/* Phones: one card per user */}
      <div className="md:hidden flex flex-col gap-3">
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-400">Loading users...</div>
        ) : pageItems.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-400">No users match</div>
        ) : pageItems.map((u) => (
          <div key={u._id} className="bg-white border border-slate-200 rounded-xl shadow-sm p-4">
            <div className="flex items-start gap-3">
              <Avatar name={displayName(u)} />
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-slate-900 truncate">{displayName(u)}</div>
                <div className="text-xs text-slate-500 flex items-center gap-1 min-w-0"><Mail size={12} className="shrink-0" /><span className="truncate">{u.email}</span></div>
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <RoleBadge role={u.role} label={roleLabel(u.role)} />
                  <StatusChip status={u.status} />
                </div>
                {u.archived && <div className="mt-1 text-[10px] font-semibold text-slate-400">Archived — not in database</div>}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 mt-3 pt-3 border-t border-slate-100">{rowActions(u, true)}</div>
          </div>
        ))}
      </div>

      <Card className="hidden md:block">
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[900px]">
              <thead>
                <tr className="ua-thead text-left border-b border-slate-200">
                  <th className="px-6 py-3 w-[30%]">User</th>
                  <th className="px-4 py-3 w-[17%]">Role</th>
                  <th className="px-4 py-3 w-[11%]">Status</th>
                  {mayViewAccess && <th className="px-4 py-3 whitespace-nowrap">Permissions</th>}
                  <th className="px-6 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <TableSkeleton rows={pageSize} columns={columns} />
                ) : pageItems.length === 0 ? (
                  <tr>
                    <td colSpan={columns} className="px-6 py-10 text-center text-sm text-slate-400">
                      {search ? `No users match "${search}".` : "No users match"}
                    </td>
                  </tr>
                ) : pageItems.map((u) => (
                  <tr key={u._id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50 transition-colors">
                    <td className="px-6 py-3.5">
                      <div className="flex items-center gap-3">
                        <Avatar name={displayName(u)} />
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-900 truncate">{displayName(u)}</div>
                          <div className="text-xs text-slate-500 flex items-center gap-1 min-w-0"><Mail size={12} className="shrink-0" /><span className="truncate">{u.email}</span></div>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3.5"><RoleBadge role={u.role} label={roleLabel(u.role)} /></td>
                    <td className="px-4 py-3.5">
                      <div className="flex flex-col items-start gap-1">
                        <StatusChip status={u.status} />
                        {u.archived && (
                          <span className="text-[10px] font-semibold text-slate-400" title="Removed from the users collection; restored when set back to Active">
                            Archived — not in database
                          </span>
                        )}
                      </div>
                    </td>
                    {mayViewAccess && (
                      <td className="px-4 py-3.5"><ViewPermissionsButton name={displayName(u)} onClick={() => onView(u)} /></td>
                    )}
                    <td className="px-6 py-3.5"><div className="flex justify-end items-center gap-1">{rowActions(u)}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!loading && total > 0 && (
            <div className="px-4 sm:px-6 py-3.5 border-t border-slate-100 bg-slate-50/60 rounded-b-xl">
              <Pagination page={page} pageSize={pageSize} totalItems={total} onPageChange={setPage} />
            </div>
          )}
        </CardContent>
      </Card>
      {!loading && total > 0 && (
        <div className="md:hidden bg-white border border-slate-200 rounded-xl px-3 py-3">
          <Pagination page={page} pageSize={pageSize} totalItems={total} onPageChange={setPage} />
        </div>
      )}
    </div>
  );
}

export default StaffUsersView;
