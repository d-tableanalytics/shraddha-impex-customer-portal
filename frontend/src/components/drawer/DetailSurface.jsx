import { motion, AnimatePresence } from "framer-motion";

/**
 * ONE BOOKING, TWO SURFACES — the side panel and the full page.
 *
 * The Sales Desk, Booking History and Indent History each open a record in a
 * drawer that has grown into the real working view of that record: pricing,
 * line editing, the PO box, allocations, the timeline, every status action.
 * Showing all of that in a panel 896px wide, over a table the reader can no
 * longer use, is the thing this replaces.
 *
 * WHAT IS NOT DONE HERE, and deliberately. The page is NOT a second
 * implementation of the drawer. Rewriting two thousand lines of booking
 * behaviour into a parallel component is how the two views start to disagree
 * about what a cancelled booking may do, and only one of them gets the next
 * permission fix. Instead the drawer keeps its entire body and swaps only its
 * CHROME: `<DetailSurface>` is the fixed overlay or the page, `<DetailPanel>`
 * is the sliding panel or the page's card. Every action, every guard and every
 * permission check inside is literally the same code on both.
 *
 * ── WHY THE PAGE DOES NOT SCROLL ITSELF ─────────────────────────────────────
 *
 * The drawer owns its scrolling: a fixed-height column whose body is the one
 * scroller. On a page that would be a second scrollbar inside the layout's
 * own, and a header pinned to a viewport the reader is not scrolling. So in
 * page mode neither wrapper constrains height — the body's `flex-1
 * overflow-y-auto` resolves to "as tall as the content, no scroller of its
 * own" — and MainLayout's `<main>` scrolls the whole thing, exactly as it does
 * for every other page.
 */

/**
 * The outermost wrapper: a modal overlay, or nothing much at all.
 *
 * @param {boolean} asPage   Render as a page rather than a drawer.
 * @param {Function} onClose Dismiss. Only the overlay uses it; a page has a
 *        Back control of its own and cannot be clicked away by accident.
 */
export const DetailSurface = ({ asPage = false, onClose, children }) => {
  if (asPage) return <div className="flex flex-col gap-4">{children}</div>;

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-50 flex justify-end">
        <motion.div
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          onClick={onClose}
          className="absolute inset-0 bg-slate-900/20 backdrop-blur-sm cursor-pointer"
        />
        {children}
      </div>
    </AnimatePresence>
  );
};

/** The record itself: the sliding panel, or the page's card. */
export const DetailPanel = ({ asPage = false, children }) => {
  if (asPage) {
    return (
      <div className="w-full bg-slate-50 rounded-2xl border border-slate-200 shadow-sm flex flex-col overflow-hidden">
        {children}
      </div>
    );
  }

  return (
    <motion.div
      initial={{ x: "100%" }} animate={{ x: 0 }} exit={{ x: "100%" }}
      transition={{ type: "spring", damping: 25, stiffness: 200 }}
      className="relative w-full max-w-4xl bg-slate-50 h-full shadow-2xl flex flex-col z-10 overflow-hidden"
    >
      {children}
    </motion.div>
  );
};

export default DetailSurface;
