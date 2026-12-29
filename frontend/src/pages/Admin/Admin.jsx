import { motion } from "framer-motion";
import { useNavigate } from "react-router-dom";
import { Users, Boxes, Store, Image as ImageIcon, Key, Mail } from "lucide-react";
import { Card, CardHeader, CardTitle } from "../../components/ui/Card";
import { Badge } from "../../components/ui/Badge";
import { useUserStore } from "../../store/userStore";
import { canManageRoles } from "../../utils/permissions";
import { canCell } from "../../utils/cellKeys";
import { ModuleInfoButton } from "../../components/common/ModuleInfoButton";

export const Admin = () => {
  const navigate = useNavigate();
  const { user } = useUserStore();
  const adminCards = [
    {
      name: "User Management",
      desc: "Add customers and set/change their category (MSIL / Customer).",
      icon: Store,
      path: "/admin/customers",
      cell: ["administration", "customers"],
    },
    {
      name: "Internal User Management",
      desc: "Create and maintain staff accounts. These people work across both portals.",
      icon: Users,
      path: "/admin/users",
      cell: ["administration", "users"],
    },
    /*
     * Roles & Permissions — this portal's modules only. The server keeps every
     * Employee Portal cell as stored on each save (backend/utils/portalGrants.js),
     * so the two portals' editors cannot strip each other's grants.
     */
    ...(canManageRoles(user)
      ? [{
          name: "Roles & Permissions",
          desc: "What each role may do in the Customer Portal, screen by screen.",
          icon: Key,
          path: "/admin/permissions",
        }]
      : []),
    {
      name: "Product Details",
      desc: "Descriptions, product images and videos, by SKU.",
      icon: ImageIcon,
      path: "/admin/product-details",
      cell: ["inventory", "product_content"],
    },
    {
      name: "Email Settings",
      desc: "Turn portal emails on or off, edit templates, recipients and report schedules.",
      icon: Mail,
      path: "/admin/email-settings",
      cell: ["administration", "email_settings"],
    },
    {
      name: "Inventory",
      desc: "Browse live stock across all brands.",
      icon: Boxes,
      path: "/inventory",
      cell: ["customer_portal", "catalogue"],
    },
  ]
    // Each card shows only when its screen's View cell is held, so a card never
    // leads to a refusal (audit F14). Cards without a cell are gated above.
    .filter((card) => !card.cell || canCell(user, card.cell[0], card.cell[1], "view") !== false);

  return (
    <motion.div
      initial={{ opacity: 0, y: 15 }}
      animate={{ opacity: 1, y: 0 }}
      className="flex flex-col gap-6"
    >
      <div className="flex items-center gap-3">
        <h1 className="text-xl font-bold text-slate-900">
          Admin Control Panel
        </h1>
        <ModuleInfoButton />
        <Badge variant="primary">{user?.user || user?.company || user?.email || user?.role || "Admin"}</Badge>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {adminCards.map((card) => (
          <Card
            key={card.name}
            className="hover:border-primary-300 transition-colors cursor-pointer select-none"
            onClick={() => navigate(card.path)}
          >
            <CardHeader className="flex flex-row items-center gap-4">
              <div className="w-10 h-10 bg-slate-50 border border-slate-100 rounded-lg flex items-center justify-center text-primary-600 shadow-sm">
                <card.icon size={18} />
              </div>
              <div>
                <CardTitle className="text-sm font-bold text-slate-800">
                  {card.name}
                </CardTitle>
                <p className="text-[11px] text-slate-400 font-semibold">
                  {card.desc}
                </p>
              </div>
            </CardHeader>
          </Card>
        ))}
      </div>
    </motion.div>
  );
};
export default Admin;
