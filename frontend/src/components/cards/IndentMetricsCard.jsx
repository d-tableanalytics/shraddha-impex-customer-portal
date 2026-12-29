import { useIndentHistoryStore } from "../../store/indentHistoryStore";
import { Card, CardContent } from "../ui/Card";
import { SkeletonLoader } from "../ui/SkeletonLoader";
import { PackageX, Boxes, Ban } from "lucide-react";

// Mirrors MetricsCard on Booking History. Only the two headline figures are
// shown; the store still computes the rest if they are ever wanted back.
export const IndentMetricsCard = () => {
  const { metrics, loading, allIndents } = useIndentHistoryStore();
  const firstLoad = loading && allIndents.length === 0;

  const items = [
    {
      label: "Total Indents",
      value: metrics.total,
      icon: <PackageX size={20} className="text-amber-600" />,
      bg: "bg-amber-50",
    },
    {
      label: "Total Qty",
      value: metrics.totalQty,
      icon: <Boxes size={20} className="text-indigo-600" />,
      bg: "bg-indigo-50",
    },
    /* Cancelled indents stay on this screen, so they need a figure of their
       own. The two tiles above count what is STILL OWED and deliberately
       exclude them — folding a cancelled indent into "Total Qty" would claim
       units nobody owes. */
    {
      label: "Cancelled",
      value: metrics.cancelled ?? 0,
      icon: <Ban size={20} className="text-error-600" />,
      bg: "bg-error-50",
    },
  ];

  return (
    // Three tiles — capped width so they keep the same proportions as the
    // six-across row on Booking History instead of stretching over the page.
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-2xl">
      {items.map((item, idx) => (
        <Card key={idx} className="border-slate-200 shadow-sm overflow-hidden">
          <CardContent className="p-3 flex items-center gap-3">
            <div
              className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 ${item.bg}`}
            >
              {item.icon}
            </div>
            <div className="min-w-0">
              <p className="text-[9px] font-bold text-slate-400 uppercase tracking-wider truncate">
                {item.label}
              </p>
              {/* A placeholder until the first load lands — a 0 here would
                  read as "you have none", which is a different fact. */}
              {firstLoad ? (
                <SkeletonLoader variant="text" className="w-10 h-6 mt-0.5" />
              ) : (
                <h3 className="text-xl font-bold text-slate-800">
                  {item.value.toLocaleString()}
                </h3>
              )}
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
};
