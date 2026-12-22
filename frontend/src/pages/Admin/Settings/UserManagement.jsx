import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Unauthorized } from '../../../components/common/Unauthorized';
import { useAdminStore } from '../../../store/adminStore';
import { useUserStore } from '../../../store/userStore';
import { Card, CardContent } from '../../../components/ui/Card';
import { Button } from '../../../components/ui/Button';
import { Modal } from '../../../components/ui/Modal';
import { ConfirmationDialog } from '../../../components/ui/ConfirmationDialog';
import { Pagination } from '../../../components/ui/Pagination';
import { usePagination } from '../../../hooks/usePagination';
import { UserPlus, Shield, Mail, Search, X, Pencil, KeyRound, SlidersHorizontal } from 'lucide-react';
import { TableSkeleton } from '../../../components/ui/TableSkeleton';
import { StaffUsersView } from './access/StaffUsersView';
import { UserAccessViewDialog, UserPermissionsEditorDialog } from './access/UserAccessDialogs';
import { RoleSelect, isDeletableRole } from './access/accessUi';
import toast from 'react-hot-toast';
import {
  canOpenUserManagement, canManageAllUsers, canManageAccount, assignableRolesFor, canManageRoles, canAction,
} from '../../../utils/permissions';
import { BrandAccessCheckboxes, BrandAccessBadges, allBrandsTicked } from '../../../components/common/BrandAccessFields';
import { ModuleInfoButton } from "../../../components/common/ModuleInfoButton";

/**
 * ── CUSTOMER NAME AND COMPANY NAME ARE TWO FIELDS ───────────────────────────
 *
 * `customerName` is the account's own name — the legal or trading name of the
 * entity we invoice. `company` is the company it trades under. They are
 * routinely different ("Sharma Traders", trading under "Sharma Group"), and
 * both are maintained independently: editing one never touches the other, and
 * neither is derived from the other.
 *
 * They are rendered SIDE BY SIDE, at the top of the customer block, because
 * that is the only arrangement in which it is obvious they are different
 * questions. Before this, `customerName` sat sixth in the master grid while
 * `company` sat in the generic pair at the top of the form, several sections
 * apart — so an admin filling the form in order met "Company" first, typed the
 * customer's name into it, and met "Customer Name" much later with the obvious
 * answer already used up. That is what made the two look like one field.
 *
 * COMPANY IS NOT REQUIRED. Plenty of accounts are a sole trader with no
 * separate company, and every account created before this field was asked for
 * has none; requiring it would block editing all of them. `customerName` is
 * required on a NEW customer, as it has always been — see
 * CUSTOMER_MASTER_FIELDS in backend/modules/users/user.controller.js, which is
 * what actually enforces it.
 */
const CUSTOMER_IDENTITY_FIELDS = [
  {
    key: 'customerName',
    label: 'Customer Name',
    placeholder: 'Legal / trading name of the customer',
    required: true,
  },
  {
    key: 'company',
    label: 'Company Name',
    placeholder: 'Company they trade under — leave blank if none',
    required: false,
  },
];

/**
 * The rest of the customer master details.
 *
 * Mirrors CUSTOMER_MASTER_FIELDS in backend/modules/users/user.controller.js,
 * less `customerName`, which is rendered above with the company it must not be
 * confused with. The backend list is unchanged and still requires it.
 */
const CUSTOMER_MASTER_FIELDS = [
  { key: 'phone', label: 'Phone Number', placeholder: '+91 98765 43210' },
  { key: 'location', label: 'Location', placeholder: 'City / area' },
  { key: 'shopNumber', label: 'Shop Number', placeholder: 'Shop / unit no.' },
  { key: 'vendorNumber', label: 'Vendor Number', placeholder: 'Vendor code' },
  { key: 'gstNumber', label: 'GST Number', placeholder: '22AAAAA0000A1Z5' },
];

/**
 * Delivery and invoice addresses.
 *
 * Mirrors CUSTOMER_ADDRESS_FIELDS in backend/modules/users/user.controller.js.
 *
 * SEPARATE from the master set above, and optional, for two reasons: an address
 * legitimately changes when a customer moves (the master fields identify the
 * legal entity and are meant not to), and every account that already exists has
 * neither, so requiring them would block editing any of them.
 *
 * Textareas, not inputs — an address is several lines, and the picklist prints
 * the newlines the admin types here.
 */
const CUSTOMER_ADDRESS_FIELDS = [
  {
    key: 'shippingAddress',
    label: 'Shipping Address',
    placeholder: 'Where goods are delivered',
  },
  {
    key: 'billingAddress',
    label: 'Billing Address',
    placeholder: 'Where the invoice goes — leave blank if same as shipping',
  },
];

/** A GST number is 15 characters. Checked loosely — format varies in practice. */
const gstLooksValid = (v) => String(v || '').trim().length === 15;
const phoneLooksValid = (v) => String(v || '').replace(/[^0-9]/g, '').length >= 7;

const PAGE_SIZE = 10;

const CATEGORY_STYLES = {
  MSIL: 'bg-primary-50 text-primary-700 border-primary-200',
  // 'Customer' is the current name for the non-MSIL category. The two older
  // spellings are still in the database on accounts written before the rename,
  // so they keep their badge colour rather than falling through to no style.
  Customer: 'bg-amber-50 text-amber-700 border-amber-200',
  'Regular Customer': 'bg-amber-50 text-amber-700 border-amber-200',
  'Non-MSIL': 'bg-amber-50 text-amber-700 border-amber-200',
  TATA: 'bg-indigo-50 text-indigo-700 border-indigo-200',
};

const STATUS_STYLES = {
  Active: 'bg-success-50 text-success-700',
  Inactive: 'bg-slate-100 text-slate-600',
  Suspended: 'bg-red-50 text-red-700',
};

const emptyForm = {
  user: '',
  company: '',
  email: '',
  password: '',
  customerName: '',
  phone: '',
  location: '',
  shopNumber: '',
  vendorNumber: '',
  gstNumber: '',
  shippingAddress: '',
  billingAddress: '',
  // The new account's access level, in the same vocabulary the edit modal and
  // the table use: 'Customer' and 'MSIL' are levels here, not a role plus a
  // category. It is turned back into { role, customerCategory } on submit.
  accessLevel: 'Customer', // overridden per audience when the Add modal opens
  // MOQ configuration. '' is "not chosen", which is NOT sent to the server —
  // see moqPayload(). An MSIL account ignores both: the server stamps the
  // exemption itself.
  moqMode: '',
  moqValue: '',
  status: 'Active',
  // Every configured brand, ticked, is put here when the Add modal opens.
  brandAccess: {},
};

/**
 * An "access level" is just a ROLE, with one exception: the Customer role is
 * split by its customer CATEGORY, because 'Customer' and 'MSIL' are one role
 * and two categories, and the person choosing in this dropdown thinks of them
 * as two options.
 *
 * EVERY LEVEL ROUND-TRIPS. This list used to be four hard-coded entries —
 * Customer, MSIL, Sales User, Admin — while the system had seven roles. The
 * consequence was not a missing option but silent data loss: accessLevelOf()
 * fell through to 'Customer' for every role it did not know, so opening an
 * Inventory Manager, Warehouse User, Management or Import Team account in the
 * edit modal showed "Customer", and saving ANY unrelated change — a phone
 * number, a status, a brand tick — wrote that back and demoted the account.
 * The comment above the old list warned about exactly this for Sales, and then
 * the same trap was left open for every role added afterwards.
 *
 * So the list is DERIVED from the roles the actor may assign rather than
 * written out. A role added to permissions.js appears here automatically, and
 * cannot fall behind again.
 */
const SALES_LEVEL = 'Sales User';

/**
 * The levels that ARE a customer. All three sit on the Customer role and
 * differ only by category, and all three trade with us — so all three need
 * the master details, and none may be created without them.
 *
 * 'TATA' is the Tata basic-flow customer type: full quantity booked and
 * reserved up front, dispatched later in partial picklists — see
 * backend/utils/tataCustomer.js and modules/sales/partialPicklist.service.js.
 * Unlike MSIL it is NOT exempt from MOQ (see moqPayload below), because
 * nothing in that workflow asked for an exemption.
 */
const CUSTOMER_LEVELS = ['Customer', 'MSIL', 'TATA'];
const isCustomerLevel = (level) => CUSTOMER_LEVELS.includes(level);

/**
 * ── MOQ CONFIGURATION ──────────────────────────────────────────────────────
 *
 * Shown for a Customer account and not for an MSIL one, because an MSIL account
 * has nothing to configure: it is MOQ-exempt by what it is, the server stamps
 * that on every write, and offering a choice that is then ignored would be a
 * worse lie than offering none. The MSIL case gets a sentence saying so.
 *
 * `moqMode` is an explicit value, never inferred from the presence of
 * `moqValue`. An account whose mode has never been set reads as "Not yet
 * configured" rather than being silently shown as one of the two real answers —
 * see the note on the null default in backend/models/User.js, which is what
 * keeps existing customers behaving exactly as they did.
 */
const MOQ_MODES = { APPLICABLE: 'APPLICABLE', NOT_APPLICABLE: 'NOT_APPLICABLE' };

/** The mode to show in the form for an account, or '' when never configured. */
const moqModeOfRow = (u) => (
  u?.moqMode === MOQ_MODES.APPLICABLE || u?.moqMode === MOQ_MODES.NOT_APPLICABLE
    ? u.moqMode
    : ''
);

/**
 * The MOQ fields to SEND, given a form and the level it is saving at.
 *
 * Three rules, each of which exists to avoid writing something nobody chose:
 *
 *   - Not a customer account, or MSIL: send nothing. MOQ is a rule about what a
 *     customer may order; MSIL is exempt by what it is and the server stamps
 *     that itself, so sending a mode would only be a second opinion.
 *   - Mode left unchosen: send nothing, so the account keeps the behaviour it
 *     has (which for an existing account is the one it has always had).
 *   - Not Applicable: send the mode alone. The server clears the value, rather
 *     than leaving a dormant number to be re-applied the next time somebody
 *     switches the mode back without looking at it.
 */
const moqPayload = (form, level) => {
  if (!isCustomerLevel(level) || level === 'MSIL') return {};
  if (form.moqMode !== MOQ_MODES.APPLICABLE && form.moqMode !== MOQ_MODES.NOT_APPLICABLE) return {};
  if (form.moqMode === MOQ_MODES.NOT_APPLICABLE) return { moqMode: MOQ_MODES.NOT_APPLICABLE };
  return {
    moqMode: MOQ_MODES.APPLICABLE,
    // '' is deliberate and meaningful: "use each product's own Multiple".
    moqValue: String(form.moqValue ?? '').trim(),
  };
};

const MoqConfiguration = ({ level, mode, value, onChange, inputCls }) => {
  if (level === 'MSIL') {
    return (
      <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
        <p className="text-xs font-bold text-slate-700">MOQ: not applicable</p>
        <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
          MSIL accounts are exempt from the minimum order quantity. This is set automatically
          and cannot be turned on for an MSIL account.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 flex flex-col gap-3">
      <div>
        <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wide">MOQ configuration</h4>
        <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
          Whether this customer&apos;s order quantities must be a multiple of the MOQ.
        </p>
      </div>

      <div className="flex flex-col gap-2">
        {[
          [MOQ_MODES.APPLICABLE, 'MOQ Applicable', 'Quantities must be a whole multiple of the MOQ.'],
          [MOQ_MODES.NOT_APPLICABLE, 'MOQ Not Applicable', 'This customer may order any quantity.'],
        ].map(([key, label, hint]) => (
          <label key={key} className="flex items-start gap-2 cursor-pointer">
            <input
              type="radio"
              className="mt-0.5"
              checked={mode === key}
              onChange={() => onChange({ moqMode: key })}
            />
            <span>
              <span className="text-xs font-bold text-slate-700">{label}</span>
              <span className="block text-[11px] text-slate-500 leading-relaxed">{hint}</span>
            </span>
          </label>
        ))}
      </div>

      {/* Never configured. Said plainly rather than pre-selecting an answer
          nobody gave — the account keeps behaving as it always has until one
          of the two above is chosen. */}
      {!mode && (
        <p className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5 leading-relaxed">
          Not yet configured. This customer currently follows the default rule: quantities must be
          a multiple of each product&apos;s own Multiple. Choose an option above to set it explicitly.
        </p>
      )}

      {mode === MOQ_MODES.APPLICABLE && (
        <Field label="MOQ value (optional)">
          <input
            type="number"
            min={1}
            step={1}
            value={value}
            onChange={(e) => onChange({ moqValue: e.target.value })}
            className={inputCls}
            placeholder="Leave blank to use each product's own Multiple"
          />
          <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
            A number here applies to every product this customer orders. Left blank, each
            product&apos;s own Multiple from the inventory master is used — which is how MOQ has
            always worked.
          </p>
        </Field>
      )}
    </div>
  );
};

/** The level an existing account currently sits at. Never guesses. */
const accessLevelOf = (u) => {
  const role = u?.role || 'Customer';
  if (role === 'Customer') {
    if (u?.customerCategory === 'MSIL') return 'MSIL';
    if (u?.customerCategory === 'TATA') return 'TATA';
    return 'Customer';
  }
  if (role === 'Sales') return SALES_LEVEL;
  return role;
};

/** What a chosen level means in the fields the server stores. */
const accessLevelToFields = (level) => {
  if (level === 'MSIL') return { role: 'Customer', customerCategory: 'MSIL' };
  if (level === 'TATA') return { role: 'Customer', customerCategory: 'TATA' };
  if (level === 'Customer') return { role: 'Customer', customerCategory: 'Customer' };
  if (level === SALES_LEVEL) return { role: 'Sales' };
  // Every other level IS the role. The category is deliberately left alone:
  // it does not apply to a staff account, and clearing it would lose the
  // category of an account moved to staff and back.
  return { role: level };
};

/**
 * Every level this actor may set, in the order the roles are listed.
 *
 * `customRoles` carries the roles a Super Admin has created since this bundle
 * was built. They are passed in rather than read from a constant, because a
 * role invented last week cannot appear in a list written last year - and a
 * role nobody can be assigned to is not much of a role.
 */
const accessLevelsFor = (actor, customRoles = []) =>
  assignableRolesFor(actor, customRoles).flatMap((role) => {
    if (role === 'Customer') return ['Customer', 'MSIL', 'TATA'];
    if (role === 'Sales') return [SALES_LEVEL];
    return [role];
  });

/**
 * ── ONE COMPONENT, TWO AUDIENCES ─────────────────────────────────────────
 *
 * `audience` decides which POPULATION this screen manages:
 *
 *   'customers'  the businesses we sell to. Sales owns this, holding
 *                MANAGE_CUSTOMER_USERS, and the server already refuses them any
 *                account whose role is not Customer.
 *   'internal'   staff — Sales, Inventory Manager, Admin. Needs MANAGE_USERS,
 *                the permission that can grant privilege.
 *
 * Parameterised rather than forked into two 900-line files: the two screens are
 * the same table, the same modals and the same API, pointed at different rows.
 * Copying it would guarantee that a fix to one silently misses the other — and
 * the thing that must NOT be shared is the population and the permission, which
 * is exactly what this prop separates.
 *
 * The routes mount it twice, and the module registry decides which route each
 * DOMAIN offers: Customer Management is customer-portal-only, Internal User
 * Management is served by both because the staff it creates work in both.
 */
export const UserManagement = ({ audience = 'internal' }) => {
  const isCustomerAudience = audience === 'customers';
  const {
    users, fetchUsers, loading, createUser, updateUser, resetUserPassword,
    roles, fetchAssignableRoles, createRole, deleteRole,
  } = useAdminStore();
  const { user } = useUserStore();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  /**
   * Arrived from Create Booking's "+ Add Customer" (`?add=1&returnTo=…`).
   *
   * The Add form opens by itself, and a created customer sends the user back
   * to where they came from with the new account's id, so Create Booking can
   * select it without a second search. Only a path inside this app is honoured
   * as a return address.
   */
  const returnTo = (() => {
    const raw = searchParams.get('returnTo') || '';
    return raw.startsWith('/') && !raw.startsWith('//') ? raw : null;
  })();
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [editUser, setEditUser] = useState(null);
  const [editForm, setEditForm] = useState(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [confirmSuspend, setConfirmSuspend] = useState(false);
  const [pwUser, setPwUser] = useState(null);
  // The account whose permission table is open (Access), if any.
  const [accessUser, setAccessUser] = useState(null);
  // The account whose permissions are shown read-only (View), if any.
  const [viewUser, setViewUser] = useState(null);
  const [newPw, setNewPw] = useState('');
  const [savingPw, setSavingPw] = useState(false);

  // Admin manages every account; Sales manages CUSTOMER accounts only. The
  // server enforces both — this decides what the screen offers.
  //
  // Customer Management also opens on its own View cell
  // (administration.customers.view), the same question the route asks. An
  // account on per-user permissions holds only the cell's new key
  // (view_customer_users), not the older manage_* keys, and was let through the
  // route only to be refused here.
  const mayOpen = canOpenUserManagement(user)
    || (isCustomerAudience && canAction(user, 'administration', 'customers', 'view'));
  const isAdmin = canManageAllUsers(user);

  /**
   * Who may hand one account access beyond its role.
   *
   * BOTH permissions, not just manage_users. The server only demands the first,
   * but the screen also has to SHOW what the account's role already grants -
   * and that comes from the roles API, which is behind manage_roles. Without it
   * the grid would render every inherited cell as empty and invite an admin to
   * "grant" forty permissions the account already had.
   *
   * Super Admin holds both through the wildcard, so this only ever excludes a
   * custom role built with user management and nothing else.
   */
  const mayGrantExtraAccess = isAdmin && canManageRoles(user);
  // The read-only Permissions popup reads the roles API too.
  const mayViewAccess = canManageRoles(user);
  // "+ Add new role" in the role dropdown (internal list).
  const mayCreateRole = isAdmin && canAction(user, 'administration', 'roles', 'create');
  const addRole = async (name) => {
    const res = await createRole({ name, description: '', grants: [], scope: 'all' });
    if (!res.success) {
      toast.error(res.error || 'Failed to create role');
      return null;
    }
    toast.success(`Role "${res.role.name}" added`);
    return res.role.name;
  };
  // The bin next to a custom role in the same dropdown. The server refuses a
  // built-in role or one that accounts still hold, and says why.
  const mayDeleteRole = isAdmin && canAction(user, 'administration', 'roles', 'delete');
  const removeRole = async (name) => {
    const role = roles.find((r) => r.name === name);
    if (!isDeletableRole(role)) {
      toast.error(`"${name}" is a built-in role and cannot be deleted.`);
      return false;
    }
    const res = await deleteRole(role._id);
    if (!res.success) {
      toast.error(res.error || 'Failed to delete role');
      return false;
    }
    toast.success(`Role "${name}" deleted`);
    const fallback = addLevels.find((l) => l !== name) || '';
    setForm((f) => (f.accessLevel === name ? { ...f, accessLevel: fallback } : f));
    return true;
  };
  const roleOption = (lvl) => ({
    value: lvl,
    label: lvl,
    deletable: isDeletableRole(roles.find((r) => r.name === lvl)),
  });

  // Add User follows the create cell for this screen's population — the same
  // one the server checks. An older server sends no grants: keep the button.
  const mayAdd = !Array.isArray(user?.grants)
    || canAction(user, "administration", isCustomerAudience ? "customers" : "users", "create");

  // The roles a Super Admin has created. Only an actor who may manage every
  // account can assign one, so nobody else pays for the fetch.
  const customRoles = roles.filter((r) => !r.isSystem).map((r) => r.name);
  // The levels this actor may create an account at. Same list the edit modal
  // offers, so an account is created at the level it would later be edited to
  // rather than through a different pair of dropdowns.
  const forAudience = (levels) => levels.filter((l) =>
    isCustomerAudience ? isCustomerLevel(l) : !isCustomerLevel(l),
  );
  const addLevels = forAudience(accessLevelsFor(user, customRoles));

  /**
   * The levels the edit modal offers.
   *
   * A non-Admin cannot change the level at all, so they are shown the one the
   * account already holds rather than a list they cannot use.
   *
   * The account's CURRENT level is always included, even for an Admin. Without
   * it a role this build does not offer — a legacy value, or one removed from
   * the list — would render as a blank select and be written away by the next
   * save, which is the same silent demotion this mapping was fixed to stop.
   */
  const editLevels = editForm
    ? [...new Set([
      ...(isAdmin ? forAudience(accessLevelsFor(user, customRoles)) : []),
      // The account's CURRENT level is always kept, even when the audience
      // filter would exclude it — otherwise a legacy value renders as a blank
      // select and is written away by the next save.
      editForm.accessLevel,
    ])].filter(Boolean)
    : [];

  /*
   * The population, before any search.
   *
   * A Customer account and a staff account are different objects with different
   * required fields, and mixing them in one list is what made "add a user" mean
   * two things. `role === 'Customer'` is the whole distinction — MSIL is a
   * customerCategory ON a Customer, not a separate role.
   */
  const audienceUsers = users.filter((u) =>
    isCustomerAudience ? u.role === 'Customer' : u.role !== 'Customer',
  );

  const q = search.trim().toLowerCase();
  /*
   * `customerName` is searchable, and on the customer list it is the field
   * people actually search by.
   *
   * The edit form has always collected it — it is the Customer Master name, the
   * legal entity we trade with — but the list neither showed it nor matched on
   * it, so an admin who had filled it in could not then find the account by it.
   * Harmless on the internal list: staff accounts carry no customerName, so the
   * extra term never matches and never costs anything.
   */
  const filteredUsers = q
    ? audienceUsers.filter((u) =>
        [u.customerName, u.user, u.company, u.email]
          .some((v) => String(v || '').toLowerCase().includes(q)),
      )
    : audienceUsers;

  const { page, setPage, pageItems: visibleUsers, total } = usePagination(filteredUsers, PAGE_SIZE);

  useEffect(() => {
    if (mayOpen) fetchUsers();
  }, [fetchUsers, mayOpen]);

  // `?add=1`: open the Add form straight away (customers only — it is what
  // Create Booking links to), then drop the flag so a reload does not reopen it.
  useEffect(() => {
    if (!isCustomerAudience || !mayAdd || searchParams.get('add') !== '1') return;
    setForm((f) => ({ ...f, accessLevel: addLevels[0] ?? f.accessLevel, brandAccess: allBrandsTicked() }));
    setShowAdd(true);
    const next = new URLSearchParams(searchParams);
    next.delete('add');
    setSearchParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCustomerAudience, mayAdd, searchParams.get('add')]);

  // The custom roles, for the access-level dropdown. Only an actor who may
  // manage every account can assign one, so a Sales user does not pay for a
  // request whose answer they could not use.
  useEffect(() => {
    if (isAdmin) fetchAssignableRoles();
  }, [isAdmin, fetchAssignableRoles]);

  // A new search gives a different result set — start it from the first page.
  useEffect(() => {
    setPage(1);
  }, [q, setPage]);

  /*
   * The gate differs by audience, and the difference is the point.
   *
   * Customer Management admits anyone who may manage customers — that includes
   * Sales, which is the role that onboards them.
   * Internal User Management demands MANAGE_USERS, so Sales cannot reach it.
   * Without that split a salesperson could open the screen that creates an
   * Admin, which is the privilege-escalation path the two permissions exist to
   * keep apart. The server enforces both again on every call.
   */
  const mayOpenThisScreen = isCustomerAudience ? mayOpen : isAdmin;
  if (user && !mayOpenThisScreen) {
    return <Unauthorized />;
  }

  const setField = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
  const setEditField = (field) => (e) => setEditForm((f) => ({ ...f, [field]: e.target.value }));

  const openEdit = (u) => {
    setEditUser(u);
    setEditForm({
      user: u.user || '',
      company: u.company || '',
      email: u.email || '',
      status: u.status || 'Active',
      accessLevel: accessLevelOf(u),
      // What the account really has. Missing means no brand, not every brand.
      brandAccess: u.brandAccess || {},
      customerName: u.customerName || '',
      phone: u.phone || '',
      location: u.location || '',
      shopNumber: u.shopNumber || '',
      vendorNumber: u.vendorNumber || '',
      gstNumber: u.gstNumber || '',
      shippingAddress: u.shippingAddress || '',
      billingAddress: u.billingAddress || '',
      // What is STORED, not what is in force — an account that has never been
      // configured shows as unconfigured rather than being pre-filled with the
      // answer the rule happens to be deriving for it today.
      moqMode: moqModeOfRow(u),
      moqValue: u.moqValue ?? '',
    });
  };

  const closeEdit = () => {
    setEditUser(null);
    setEditForm(null);
    setConfirmSuspend(false);
  };

  const handleEditSave = async (e) => {
    e.preventDefault();
    if (!editForm.email) {
      toast.error('Email is required');
      return;
    }
    // Suspending deletes the account from the users collection — confirm first.
    if (editForm.status === 'Suspended' && editUser.status !== 'Suspended') {
      setConfirmSuspend(true);
      return;
    }
    await saveEdit();
  };

  const saveEdit = async () => {
    setSavingEdit(true);
    const { accessLevel, moqMode: _m, moqValue: _v, ...details } = editForm;
    const res = await updateUser(editUser._id, {
      ...details,
      ...accessLevelToFields(accessLevel),
      // Switching an account TO MSIL sends no MOQ fields at all; the server
      // resolves the exemption from the category it is being given, which is
      // what stops a stale "Applicable" surviving the switch.
      ...moqPayload(editForm, accessLevel),
    });
    setSavingEdit(false);
    setConfirmSuspend(false);
    if (res.success) {
      const restored = editUser.archived && editForm.status !== 'Suspended';
      toast.success(
        editForm.status === 'Suspended'
          ? 'Account suspended and removed from the database'
          : restored
            ? 'Account restored to the database'
            : 'User updated',
      );
      closeEdit();
    } else {
      toast.error(res.error || 'Failed to update user');
    }
  };

  const openResetPw = (u) => {
    setPwUser(u);
    setNewPw('');
  };

  const handleResetPw = async (e) => {
    e.preventDefault();
    if (newPw.length < 5) {
      toast.error('Password must be at least 5 characters');
      return;
    }
    setSavingPw(true);
    const res = await resetUserPassword(pwUser._id, newPw);
    setSavingPw(false);
    if (res.success) {
      toast.success(`Password reset for ${pwUser.email}`);
      setPwUser(null);
      setNewPw('');
    } else {
      toast.error(res.error || 'Failed to reset password');
    }
  };

  const handleCategoryChange = async (userId, customerCategory) => {
    const res = await updateUser(userId, { customerCategory });
    if (res.success) {
      toast.success(`Category updated to ${customerCategory}`);
    } else {
      toast.error(res.error || 'Failed to update category');
    }
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    if (!form.email || !form.password) {
      toast.error('Email and password are required');
      return;
    }

    // The six master details are mandatory for a customer — MSIL included,
    // since MSIL is a customer category and not a staff role — and the server
    // refuses the create without them. Checked here so the answer names the
    // missing fields while the form is still open, rather than after a 400.
    //
    // The identity pair is folded in on its `required` flag: Customer Name is
    // one of the six the server demands, Company Name deliberately is not.
    if (isCustomerLevel(form.accessLevel)) {
      const required = [
        ...CUSTOMER_IDENTITY_FIELDS.filter((f) => f.required),
        ...CUSTOMER_MASTER_FIELDS,
      ];
      const missing = required.filter((f) => !String(form[f.key] || '').trim());
      if (missing.length) {
        toast.error(`Required: ${missing.map((f) => f.label).join(', ')}`);
        return;
      }
      if (!phoneLooksValid(form.phone)) {
        toast.error('Enter a valid phone number.');
        return;
      }
      if (!gstLooksValid(form.gstNumber)) {
        toast.error('A GST number is 15 characters.');
        return;
      }
    }

    setSaving(true);
    // The server stores a role and a category, not a level. The MOQ fields are
    // rebuilt by moqPayload() rather than spread from the form, so an unchosen
    // mode is absent from the request instead of being sent as ''.
    const { accessLevel, moqMode: _m, moqValue: _v, ...details } = form;
    const res = await createUser({
      ...details,
      ...accessLevelToFields(accessLevel),
      ...moqPayload(form, accessLevel),
    });
    setSaving(false);
    if (res.success) {
      const opensAccess = !isCustomerAudience && mayGrantExtraAccess && res.user?._id;
      toast.success(opensAccess ? 'User created — now tick what they can access' : 'User created');
      setForm(emptyForm);
      setShowAdd(false);
      // A new staff account opens straight on its permission table.
      if (opensAccess) setAccessUser(res.user);
      // Back to Create Booking with the new customer pre-selected.
      if (returnTo && isCustomerLevel(accessLevel) && res.user?._id) {
        const joiner = returnTo.includes('?') ? '&' : '?';
        navigate(`${returnTo}${joiner}customer=${encodeURIComponent(res.user._id)}`);
      }
    } else {
      toast.error(res.error || 'Failed to create user');
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {isCustomerAudience ? (<>
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-4">
        <div>
          <div className="flex items-center gap-1.5">
            <h2 className="text-lg font-bold text-slate-800">
              {isCustomerAudience ? 'Customer Management' : 'Internal User Management'}
            </h2>
            <ModuleInfoButton />
          </div>
          <p className="text-sm text-slate-500">
            {isCustomerAudience
              ? 'Onboard and maintain the businesses we sell to — categories, brand access and contact details.'
              : 'Create and maintain staff accounts. These people work across both portals.'}
          </p>
          {returnTo && isCustomerAudience && (
            <button
              type="button"
              onClick={() => navigate(returnTo)}
              className="mt-1 text-xs font-bold text-primary-600 hover:text-primary-700"
            >
              ← Back to Create Booking
            </button>
          )}
        </div>
        <div className="flex items-center gap-3">
          <div className="relative w-full sm:w-72">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                isCustomerAudience
                  ? 'Search by customer, contact, company or email...'
                  : 'Search by name, company or email...'
              }
              className="w-full pl-9 pr-8 py-2 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 text-slate-800"
            />
            {search && (
              <X
                size={14}
                onClick={() => setSearch('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 cursor-pointer hover:text-slate-600"
              />
            )}
          </div>
          {mayAdd && (
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              // Open at a level this audience can actually create, so the first
              // thing an admin sees is not a role they must immediately change.
              // Every configured brand ticked by default, as the built-in three were.
              setForm((f) => ({ ...f, accessLevel: addLevels[0] ?? f.accessLevel, brandAccess: allBrandsTicked() }));
              setShowAdd(true);
            }}
            className="shrink-0"
          >
            <UserPlus size={16} className="mr-2" />
            Add User
          </Button>
          )}
        </div>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="px-6 py-4 font-bold text-slate-600">
                    {isCustomerAudience ? 'Customer' : 'User'}
                  </th>
                  {/*
                    ROLE IS AN INTERNAL-LIST COLUMN.

                    Every row on the customer list is `role === 'Customer'` by
                    construction — `audienceUsers` filters on exactly that — so
                    the column printed the same word on every row and carried no
                    information at all. What actually distinguishes one customer
                    from another is the Customer Category beside it, which is
                    MSIL vs non-MSIL and is editable in place.

                    It stays on the INTERNAL list, where it is the column that
                    matters: Admin, Sales, Inventory Manager and a Super Admin's
                    custom roles all appear there.
                  */}
                  {!isCustomerAudience && (
                    <th className="px-6 py-4 font-bold text-slate-600">Role</th>
                  )}
                  {/*
                    CUSTOMER-ONLY COLUMNS.
                    `customerCategory` is MSIL vs non-MSIL, and `brandAccess`
                    scopes which brands a CUSTOMER may order — see the note on
                    INVENTORY_ROLES in backend/config/permissions.js, which says
                    the flags exist to scope customers and that staff roles see
                    every brand regardless.

                    On the internal list they were worse than merely redundant:
                    the Category cell fell back to printing the account's role,
                    duplicating the column beside it, and Brand Access rendered a
                    red "None" against inventory staff who in fact see all three
                    brands. A column that states the opposite of the truth is
                    worse than no column.
                  */}
                  {isCustomerAudience && (
                    <>
                      <th className="px-6 py-4 font-bold text-slate-600">Customer Category</th>
                      <th className="px-6 py-4 font-bold text-slate-600">Brand Access</th>
                    </>
                  )}
                  <th className="px-6 py-4 font-bold text-slate-600">Status</th>
                  <th className="px-6 py-4 font-bold text-slate-600 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {/* The skeleton tracks the header count — five on the customer
                    list (User, Category, Brands, Status, Actions), four on the
                    internal one (User, Role, Status, Actions). A fixed 6 drew
                    phantom columns on both. */}
                {loading ? (
                  <TableSkeleton rows={PAGE_SIZE} columns={isCustomerAudience ? 5 : 4} />
                ) : filteredUsers.length === 0 ? (
                  <tr>
                    {/* Must track the header count: five on the customer list
                        and four on the internal one, now that Role is shown only
                        on the latter. A fixed number leaves the empty-state row
                        spanning past the last column. */}
                    <td colSpan={isCustomerAudience ? 5 : 4} className="px-6 py-12 text-center text-slate-400">
                      {q ? `No users match "${search}".` : 'No users found.'}
                    </td>
                  </tr>
                ) : (
                  visibleUsers.map((u) => {
                    /*
                     * WHAT THIS ACCOUNT IS CALLED.
                     *
                     * On the CUSTOMER list the Customer Master name leads, which
                     * is the same order Booking History, the Sales Desk and
                     * every export resolve a customer in (see
                     * utils/historyExportColumns.js). Before this, an account
                     * with a customerName filled in was still listed by its
                     * contact person, so the screen that captures the field was
                     * the one screen that did not show it.
                     *
                     * The INTERNAL list is unchanged: staff have no
                     * customerName, and `u.customerName` is null for every one
                     * of them, so the leading term simply falls through.
                     */
                    const displayName =
                      (isCustomerAudience ? u.customerName : null)
                      || u.user || u.company || u.email;
                    /*
                     * The contact person, shown only when it is not already the
                     * headline. Two customers at one company are otherwise
                     * indistinguishable in the list — the defect
                     * services/orders.js records for Booking History, which had
                     * the same cause.
                     */
                    const contactLine =
                      isCustomerAudience && u.user && u.user !== displayName ? u.user : null;
                    /*
                     * The company, shown on its own line and only when it is
                     * not already the headline.
                     *
                     * The list showed one name per row, so on an account where
                     * the customer and the company differ — most of them — the
                     * company was invisible on the screen that collects it, and
                     * an admin checking which of two similarly named accounts
                     * they were looking at had to open the edit form to find
                     * out. Legacy accounts with no company simply have no line,
                     * rather than an empty one.
                     */
                    const companyLine =
                      isCustomerAudience && u.company && u.company !== displayName ? u.company : null;
                    // A customer category belongs to CUSTOMERS. Testing against
                    // Admin alone meant every staff role — Sales, Inventory
                    // Manager, Warehouse, Management — was offered an
                    // MSIL/Customer dropdown that means nothing for them, and
                    // could be set to a value that never applies. Staff work
                    // across both categories by definition.
                    const isCustomer = (u.role || 'Customer') === 'Customer';
                    return (
                      <tr key={u._id} className="hover:bg-slate-50 transition-colors">
                        <td className="px-6 py-4">
                          <div className="flex items-center gap-3">
                            <div className="w-10 h-10 rounded-full bg-slate-200 flex items-center justify-center text-slate-600 font-bold uppercase">
                              {displayName?.charAt(0) || 'U'}
                            </div>
                            <div className="flex flex-col min-w-0">
                              <span className="font-bold text-slate-800 truncate">{displayName}</span>
                              {companyLine && (
                                <span className="text-xs font-semibold text-slate-600 truncate" title={`Company: ${companyLine}`}>
                                  {companyLine}
                                </span>
                              )}
                              {contactLine && (
                                <span className="text-xs text-slate-500 truncate" title={`Contact: ${contactLine}`}>
                                  {contactLine}
                                </span>
                              )}
                              <span className="text-xs text-slate-500 flex items-center gap-1 min-w-0">
                                <Mail size={12} className="shrink-0" />
                                <span className="truncate">{u.email}</span>
                              </span>
                            </div>
                          </div>
                        </td>
                        {!isCustomerAudience && (
                          <td className="px-6 py-4">
                            <span className="px-2 py-1 bg-primary-50 text-primary-700 text-xs font-semibold rounded flex items-center gap-1 w-fit">
                              <Shield size={12} /> {u.role || 'Customer'}
                            </span>
                          </td>
                        )}
                        {isCustomerAudience && (
                          <>
                        <td className="px-6 py-4">
                          {isCustomer ? (
                            <select
                              value={['MSIL', 'TATA'].includes(u.customerCategory) ? u.customerCategory : 'Customer'}
                              onChange={(e) => handleCategoryChange(u._id, e.target.value)}
                              disabled={u.archived}
                              title={u.archived ? 'Restore the account to Active to edit it' : undefined}
                              className={`text-xs font-bold rounded-md border px-2.5 py-1.5 outline-none cursor-pointer focus:ring-2 focus:ring-primary-500/20 disabled:opacity-50 disabled:cursor-not-allowed ${CATEGORY_STYLES[u.customerCategory] || CATEGORY_STYLES.Customer}`}
                            >
                              <option value="Customer">Customer</option>
                              <option value="MSIL">MSIL</option>
                              <option value="TATA">TATA</option>
                            </select>
                          ) : (
                            /* Was hardcoded "N/A (Admin)", which labelled a Sales
                               user as an Admin. Staff work across both MSIL and
                               Customer, so the honest value is the role held. */
                            <span
                              title={`Customer category does not apply to a ${u.role} account — they work across both MSIL and Customer.`}
                              className="px-2 py-1 bg-slate-100 text-slate-600 text-xs font-bold rounded-md border border-slate-200 w-fit inline-block"
                            >
                              {u.role}
                            </span>
                          )}
                        </td>
                        <td className="px-6 py-4">
                          <div className="flex gap-1.5 flex-wrap max-w-[150px]">
                            <BrandAccessBadges value={u.brandAccess} />
                          </div>
                        </td>
                          </>
                        )}
                        <td className="px-6 py-4">
                          <div className="flex flex-col items-start gap-1">
                            <span className={`px-2 py-1 text-xs font-bold rounded-full ${STATUS_STYLES[u.status] || STATUS_STYLES.Inactive}`}>
                              {u.status || 'Active'}
                            </span>
                            {u.archived && (
                              <span className="text-[10px] font-semibold text-slate-400" title="Removed from the users collection; restored when set back to Active">
                                Archived — not in database
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <div className="flex items-center justify-end gap-2">
                            {/* Only accounts this actor may manage. A
                                salesperson sees staff rows (never, in fact —
                                the API scopes them out) but could not act on
                                one, so no button is offered for it. */}
                            {canManageAccount(user, u) && (
                              <>
                                <Button size="sm" variant="outline" onClick={() => openEdit(u)}>
                                  <Pencil size={14} className="mr-1.5" />
                                  Edit
                                </Button>
                                <Button size="sm" variant="outline" onClick={() => openResetPw(u)} title="Reset password">
                                  <KeyRound size={14} className="mr-1.5" />
                                  Password
                                </Button>
                                {/* Extra access is admin-only, and meaningless
                                    for an archived row - that account is not in
                                    the users collection, so there is nothing to
                                    write to until it is restored. */}
                                {mayGrantExtraAccess && !u.archived && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => setAccessUser(u)}
                                    title="Grant this account access beyond its role"
                                  >
                                    <SlidersHorizontal size={14} className="mr-1.5" />
                                    Access
                                  </Button>
                                )}
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {!loading && total > 0 && (
            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50/60 rounded-b-xl">
              <Pagination
                page={page}
                pageSize={PAGE_SIZE}
                totalItems={total}
                onPageChange={setPage}
              />
            </div>
          )}
        </CardContent>
      </Card>
      </>) : (
        <StaffUsersView
          subtitle="Create and maintain staff accounts. These people work across both portals."
          infoButton={<ModuleInfoButton />}
          search={search}
          onSearch={setSearch}
          users={filteredUsers}
          loading={loading}
          pageSize={PAGE_SIZE}
          mayViewAccess={mayViewAccess}
          actionsFor={(u) => {
            const may = canManageAccount(user, u);
            return { edit: may, password: may, access: may && mayGrantExtraAccess && !u.archived };
          }}
          onView={setViewUser}
          onEdit={openEdit}
          onPassword={openResetPw}
          onAccess={setAccessUser}
          addButton={mayAdd && (
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setForm((f) => ({ ...f, accessLevel: addLevels[0] ?? f.accessLevel, brandAccess: allBrandsTicked() }));
                setShowAdd(true);
              }}
              className="shrink-0 whitespace-nowrap !py-2"
            >
              <UserPlus size={16} className="mr-1.5" />
              Add User
            </Button>
          )}
        />
      )}

      {/* Add User modal */}
      <Modal isOpen={showAdd} onClose={() => setShowAdd(false)} title="Add User">
        <form onSubmit={handleCreate} className="flex flex-col gap-4">
          {/* `user` is the CONTACT PERSON — the human to ring — and is a
              different fact again from the customer and the company. Relabelled
              from the bare "Name", which is what let it be read as either.

              Company Name moves into the customer block below for a customer
              account, so it sits beside the Customer Name it must not be
              confused with; a STAFF account has no such block, so it keeps the
              field here. See CUSTOMER_IDENTITY_FIELDS. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Contact Person">
              <input value={form.user} onChange={setField('user')} className={inputCls} placeholder="Who to contact at this account" />
            </Field>
            {!isCustomerLevel(form.accessLevel) && (
              <Field label="Company">
                <input value={form.company} onChange={setField('company')} className={inputCls} placeholder="Company name" />
              </Field>
            )}
          </div>
          <Field label="Email *">
            <input type="email" value={form.email} onChange={setField('email')} className={inputCls} placeholder="customer@example.com" required />
          </Field>
          <Field label="Password *">
            <input type="text" value={form.password} onChange={setField('password')} className={inputCls} placeholder="Initial password" required />
          </Field>

          {/* The role comes BEFORE the master details, because it decides
              whether they are asked for at all. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Role">
              {/* One list, the same one the edit modal offers. Customer and
                  MSIL are LEVELS here rather than a role plus a separate
                  category dropdown: they are the two kinds of customer the
                  business has, and asking for them in two places offered an
                  MSIL category on an Inventory Manager, where nothing reads it.

                  Only what this actor may assign is listed. A salesperson gets
                  Customer and MSIL and nothing else — the server refuses
                  anything wider, so offering it would only produce a 403.
                  Inventory roles work the business's own stock rather than
                  their own orders, so they see every brand and none of the
                  ordering screens. */}
              {isCustomerAudience ? (
              <select
                value={form.accessLevel}
                onChange={setField('accessLevel')}
                className={inputCls}
                disabled={addLevels.length === 1}
              >
                {addLevels.map((lvl) => (
                  <option key={lvl} value={lvl}>{lvl}</option>
                ))}
              </select>
              ) : (
                <RoleSelect
                  value={form.accessLevel}
                  options={addLevels.map(roleOption)}
                  onChange={(accessLevel) => setForm((f) => ({ ...f, accessLevel }))}
                  onAddRole={mayCreateRole ? addRole : null}
                  onDeleteRole={mayDeleteRole ? removeRole : null}
                />
              )}
            </Field>
            <Field label="Status">
              <select value={form.status} onChange={setField('status')} className={inputCls}>
                <option value="Active">Active</option>
                <option value="Inactive">Inactive</option>
                <option value="Suspended">Suspended</option>
              </select>
            </Field>
          </div>

          {/* Customer master details — shown for a Customer or an MSIL account,
              and for nothing else. Directly under the role so it appears the
              moment one of those two is chosen; a staff account has no GST or
              shop number and is never asked for one.

              All six are mandatory at creation — the server refuses a customer
              without them — and they are what Booking History shows as the
              customer's name, location and phone. They can be corrected later
              in the edit modal. */}
          {/* MOQ configuration, directly under the role: choosing MSIL answers
              it (exempt), choosing Customer asks the question. */}
          {isCustomerLevel(form.accessLevel) && (
            <MoqConfiguration
              level={form.accessLevel}
              mode={form.moqMode}
              value={form.moqValue}
              onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
              inputCls={inputCls}
            />
          )}

          {isCustomerLevel(form.accessLevel) && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-4 flex flex-col gap-3">
              <div>
                <h4 className="text-xs font-bold text-amber-800 uppercase tracking-wide">
                  Customer master details
                </h4>
                <p className="text-[11px] text-amber-700 mt-0.5 leading-relaxed">
                  Required for {form.accessLevel === 'MSIL' ? 'an MSIL' : form.accessLevel === 'TATA' ? 'a TATA' : 'a Customer'} account —
                  these identify the entity we trade with, and appear with the account's bookings.
                </p>
              </div>
              {/* THE TWO NAMES, SIDE BY SIDE. See CUSTOMER_IDENTITY_FIELDS
                  for why they lead this block and why only the first is
                  required. */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {CUSTOMER_IDENTITY_FIELDS.map((f) => (
                  <Field key={f.key} label={f.required ? `${f.label} *` : f.label}>
                    <input
                      value={form[f.key]}
                      onChange={setField(f.key)}
                      className={inputCls}
                      placeholder={f.placeholder}
                      required={f.required}
                    />
                  </Field>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {CUSTOMER_MASTER_FIELDS.map((f) => (
                  <Field key={f.key} label={`${f.label} *`}>
                    <input
                      value={form[f.key]}
                      onChange={setField(f.key)}
                      className={inputCls}
                      placeholder={f.placeholder}
                      required
                    />
                  </Field>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                {CUSTOMER_ADDRESS_FIELDS.map((f) => (
                  <Field key={f.key} label={f.label}>
                    <textarea
                      value={form[f.key]}
                      onChange={setField(f.key)}
                      className={`${inputCls} min-h-[64px] resize-y`}
                      placeholder={f.placeholder}
                      rows={3}
                    />
                  </Field>
                ))}
              </div>
            </div>
          )}

           {/* Customer-only: brand access scopes which brands a CUSTOMER may
               order. Staff roles see every brand regardless. */}
           {isCustomerAudience && (
           <div className="flex flex-col gap-2 mt-1">
             <span className="text-xs font-bold text-slate-600">Brand Access</span>
             <BrandAccessCheckboxes
               value={form.brandAccess}
               onChange={(brandAccess) => setForm((f) => ({ ...f, brandAccess }))}
             />
           </div>
           )}

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 mt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setShowAdd(false)}>Cancel</Button>
            <Button type="submit" variant="primary" size="sm" disabled={saving}>
              {saving ? 'Creating...' : 'Create User'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Edit User modal */}
      <Modal isOpen={!!editUser} onClose={closeEdit} title="Edit User">
        {editForm && (
          <form onSubmit={handleEditSave} className="flex flex-col gap-4">
            {/* As the Add form: the contact person here, and Company Name
                beside Customer Name in the customer block below. */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Contact Person">
                <input value={editForm.user} onChange={setEditField('user')} className={inputCls} placeholder="Who to contact at this account" />
              </Field>
              {!isCustomerLevel(editForm.accessLevel) && (
                <Field label="Company">
                  <input value={editForm.company} onChange={setEditField('company')} className={inputCls} placeholder="Company name" />
                </Field>
              )}
            </div>
            <Field label="Email *">
              <input type="email" value={editForm.email} onChange={setEditField('email')} className={inputCls} placeholder="customer@example.com" required />
            </Field>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Role">
                {/* EVERY role can be changed here, in either direction — an
                    account is not stuck with the role it was created under.
                    Which roles are offered is Admin's alone: the server refuses
                    a role change from anyone else, so a salesperson sees the
                    level their customer holds but cannot move it. */}
                {isCustomerAudience ? (
                <select
                  value={editForm.accessLevel}
                  onChange={setEditField('accessLevel')}
                  className={inputCls}
                  disabled={!isAdmin}
                  title={isAdmin ? undefined : 'Only an administrator can change an account role.'}
                >
                  {editLevels.map((lvl) => (
                    <option key={lvl} value={lvl}>{lvl}</option>
                  ))}
                </select>
                ) : (
                  <RoleSelect
                    value={editForm.accessLevel}
                    options={editLevels.map(roleOption)}
                    onChange={(accessLevel) => setEditForm((f) => ({ ...f, accessLevel }))}
                    onAddRole={mayCreateRole ? addRole : null}
                    onDeleteRole={mayDeleteRole ? removeRole : null}
                    disabled={!isAdmin}
                    title={isAdmin ? undefined : 'Only an administrator can change an account role.'}
                  />
                )}
              </Field>
               <Field label="Status">
                 <select value={editForm.status} onChange={setEditField('status')} className={inputCls}>
                   <option value="Active">Active</option>
                   <option value="Inactive">Inactive</option>
                   {/* Suspending deletes the account, so it needs the DELETE cell for
                       this account (administration.customers/users.delete), not edit.
                       Kept for an already-suspended account so the select shows it. */}
                   {(canManageAccount(user, editUser, 'delete') || editUser?.status === 'Suspended') && (
                     <option value="Suspended">Suspended</option>
                   )}
                 </select>
               </Field>
             </div>

            {/* Customer master details — follows the level CHOSEN above, not
                the one the account was opened at, so moving a staff account to
                Customer or MSIL asks for them straight away instead of after a
                save and a reopen. */}
            {isCustomerLevel(editForm.accessLevel) && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <Shield size={13} className="text-slate-400" />
                  <h4 className="text-xs font-bold text-slate-600 uppercase tracking-wide">
                    Customer master details
                  </h4>
                </div>
                {/* The two names, side by side — see the Add form above. */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-1">
                  {CUSTOMER_IDENTITY_FIELDS.map((f) => (
                    <Field key={f.key} label={f.label}>
                      <input
                        value={editForm[f.key]}
                        onChange={setEditField(f.key)}
                        className={inputCls}
                        placeholder={f.placeholder}
                      />
                    </Field>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-1">
                  {CUSTOMER_MASTER_FIELDS.map((f) => (
                    <Field key={f.key} label={f.label}>
                      <input
                        value={editForm[f.key]}
                        onChange={setEditField(f.key)}
                        className={inputCls}
                        placeholder={f.placeholder}
                      />
                    </Field>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                  {CUSTOMER_ADDRESS_FIELDS.map((f) => (
                    <Field key={f.key} label={f.label}>
                      <textarea
                        value={editForm[f.key]}
                        onChange={setEditField(f.key)}
                        className={`${inputCls} min-h-[64px] resize-y`}
                        placeholder={f.placeholder}
                        rows={3}
                      />
                    </Field>
                  ))}
                </div>
              </div>
            )}

            {/* MOQ configuration for an existing customer. The requirement
                that an admin can change this later is this control. */}
            {isCustomerLevel(editForm.accessLevel) && (
              <MoqConfiguration
                level={editForm.accessLevel}
                mode={editForm.moqMode}
                value={editForm.moqValue}
                onChange={(patch) => setEditForm((f) => ({ ...f, ...patch }))}
                inputCls={inputCls}
              />
            )}

            {/* What each status actually does, stated where the choice is made. */}
            {editForm.status === 'Suspended' && (
              <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                Suspending deletes this account from the users database. Its bookings and indents
                are kept, and setting the status back to Active recreates the account exactly as it
                was.
              </p>
            )}
            {editForm.status === 'Inactive' && (
              <p className="text-xs font-semibold text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                An inactive account stays in the database but cannot sign in.
              </p>
            )}
            {editUser?.archived && editForm.status !== 'Suspended' && (
              <p className="text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                Saving restores this account to the database with its original ID, so its history
                reattaches.
              </p>
            )}
 
             {/* Customer-only — see the note in the Add modal. */}
             {isCustomerAudience && (
             <div className="flex flex-col gap-2 mt-1">
               <span className="text-xs font-bold text-slate-600">Brand Access</span>
               <BrandAccessCheckboxes
                 value={editForm.brandAccess}
                 onChange={(brandAccess) => setEditForm((f) => ({ ...f, brandAccess }))}
               />
             </div>
             )}

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 mt-2">
              <Button type="button" variant="outline" size="sm" onClick={closeEdit}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" disabled={savingEdit}>
                {savingEdit ? 'Saving...' : 'Save Changes'}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      <ConfirmationDialog
        isOpen={confirmSuspend}
        onClose={() => setConfirmSuspend(false)}
        onConfirm={saveEdit}
        loading={savingEdit}
        title="Suspend this account?"
        confirmText="Suspend & remove"
        variant="danger"
        description={`${editUser?.user || editUser?.company || editUser?.email} will be deleted from the users database and will not be able to sign in. Their bookings and indents are kept, and setting the account back to Active recreates it exactly as it was.`}
      />

      {/* Reset Password modal */}
      {/* Access: the account's own permission table, both panels. */}
      <UserPermissionsEditorDialog user={accessUser} users={users} onClose={() => setAccessUser(null)} />
      {/* View: read-only, only what the account can open and do. */}
      <UserAccessViewDialog
        user={viewUser}
        onClose={() => setViewUser(null)}
        canChange={!!viewUser && mayGrantExtraAccess && canManageAccount(user, viewUser) && !viewUser.archived}
        onChangeAccess={() => { const u = viewUser; setViewUser(null); setAccessUser(u); }}
      />

      <Modal isOpen={!!pwUser} onClose={() => setPwUser(null)} title="Reset Password" size="sm">
        {pwUser && (
          <form onSubmit={handleResetPw} className="flex flex-col gap-4">
            <p className="text-sm text-slate-600">
              Set a new password for{' '}
              <span className="font-bold text-slate-800">{pwUser.user || pwUser.company || pwUser.email}</span>.
              The user can sign in with it immediately.
            </p>
            <Field label="New Password *">
              <input
                type="text"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                className={inputCls}
                placeholder="At least 5 characters"
                autoFocus
                required
              />
            </Field>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 mt-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setPwUser(null)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" disabled={savingPw}>
                {savingPw ? 'Resetting...' : 'Reset Password'}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
};

const inputCls =
  'w-full px-3 py-2 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-500/20 text-slate-800';

const Field = ({ label, children }) => (
  <div className="flex flex-col gap-1.5">
    <label className="text-xs font-bold text-slate-600">{label}</label>
    {children}
  </div>
);

export default UserManagement;
