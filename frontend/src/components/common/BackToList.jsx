import { useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";

/**
 * "← Back to <the listing>", for the full-page record views.
 *
 * It navigates to the LISTING ROUTE rather than stepping back through browser
 * history, and that is the point rather than a shortcut: history would also
 * walk back out of the app when the page was opened from a bookmark, an email
 * link or a notification, and would land on the previous record when the
 * reader has opened three in a row.
 *
 * Nothing is lost by going to the route. Each listing keeps its filters, its
 * search and its page number in a store that outlives the page — see the note
 * on `resetPage` in orderHistoryStore.applyFilters, which is what stops the
 * list's own reload tipping the reader back to page 1 on arrival.
 */
export const BackToList = ({ to, label }) => {
  const navigate = useNavigate();

  return (
    <button
      type="button"
      onClick={() => navigate(to)}
      className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 -ml-1.5 text-xs font-bold text-slate-500 transition-colors hover:bg-slate-100 hover:text-primary-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
    >
      <ArrowLeft size={14} aria-hidden="true" />
      {label}
    </button>
  );
};

export default BackToList;
