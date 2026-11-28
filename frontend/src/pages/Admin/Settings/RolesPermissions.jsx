import { AccessControlPanel } from "./access/AccessControlPanel";
import { ModuleInfoButton } from "../../../components/common/ModuleInfoButton";

/**
 * Roles & Permissions (Customer Portal).
 *
 * The unified screen, identical in the ERP (./access/AccessControlPanel.jsx):
 * every role with its users, and both panels' modules - ERP and Customer
 * Portal - on one matrix, because both read and write the same `roles` and
 * `users` documents. A change saved here is the change the ERP sees, and the
 * other way round.
 */
export const RolesPermissions = () => (
  <div className="flex flex-col gap-5">
    <div>
      <nav aria-label="Breadcrumb" className="text-[11px] font-semibold text-slate-400 mb-1.5">
        Administration <span className="mx-1 text-slate-300">/</span>
        <span className="text-slate-600">Roles &amp; Permissions</span>
      </nav>
      <div className="flex items-center gap-1.5">
        <h2 className="text-xl font-bold text-slate-900">Roles &amp; Permissions</h2>
        <ModuleInfoButton />
      </div>
      <p className="text-sm text-slate-500 mt-0.5">
        One place for both panels: set what each role can do in the ERP and the Customer Portal, and give any user extra access.
      </p>
    </div>

    <AccessControlPanel />
  </div>
);

export default RolesPermissions;
