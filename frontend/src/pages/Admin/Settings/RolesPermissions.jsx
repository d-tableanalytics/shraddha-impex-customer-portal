import { AccessControlPanel } from "./access/AccessControlPanel";
import { KeyRound } from "lucide-react";
import { TitleTile } from "./access/accessUi";
import { ModuleInfoButton } from "../../../components/common/ModuleInfoButton";

/**
 * User Permissions (Customer Portal).
 *
 * The unified screen, identical in the Employee Portal (./access/AccessControlPanel.jsx):
 * pick an account and tick what it can open and do in both panels. Both panels
 * read and write the same `users` documents, so a change saved here is the
 * change the Employee Portal sees, and the other way round.
 */
export const RolesPermissions = () => (
  <div className="flex flex-col gap-5">
    <div>
      <nav aria-label="Breadcrumb" className="text-[11px] font-semibold text-slate-400 mb-1.5">
        Administration <span className="mx-1 text-slate-300">/</span>
        <span className="text-slate-600">User Permissions</span>
      </nav>
      <div className="flex items-center gap-3">
        <TitleTile icon={KeyRound} />
        <div className="flex items-center gap-1.5">
          <h2 className="text-xl font-bold text-slate-900">User Permissions</h2>
          <ModuleInfoButton />
        </div>
      </div>
      <p className="text-sm text-slate-500 mt-1">
        Choose a user and tick what they can open and do in the Employee Portal and the Customer Portal.
      </p>
    </div>

    <AccessControlPanel />
  </div>
);

export default RolesPermissions;
