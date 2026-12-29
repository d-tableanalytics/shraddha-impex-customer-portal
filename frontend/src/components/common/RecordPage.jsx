import { Loader2, FileQuestion } from "lucide-react";

import { PageHeader } from "./PageHeader";
import { BackToList } from "./BackToList";

/**
 * The frame every full-page record view shares: a way back, a title, and the
 * three states a page reached by URL has to be able to be in.
 *
 * A drawer could only ever open over a row that was already on screen, so it
 * never had to answer "what if this record does not exist". A page can be
 * reached from a bookmark, a stale link in an email, or a record somebody else
 * cancelled an hour ago, so it answers all three here rather than each page
 * inventing its own wording:
 *
 *   loading  the record is being read. The way back is already on screen, so
 *            a slow read is never a dead end.
 *   missing  there is no such record for this reader. Said plainly, with the
 *            way back, instead of an empty card.
 *   denied   the route guard would have caught most of these, but the page
 *            re-checks because the permission is the page's own business —
 *            the same belt-and-braces every other guarded page here uses.
 */
export const RecordPage = ({
  title,
  subtitle,
  backTo,
  backLabel,
  state = "ready",
  missingTitle = "Not found",
  missingMessage,
  deniedMessage,
  infoKey,
  actions,
  children,
}) => (
  <div className="flex flex-col gap-6">
    <PageHeader
      title={title}
      subtitle={subtitle}
      actions={actions}
      infoKey={infoKey}
      back={<BackToList to={backTo} label={backLabel} />}
    />

    {state === "loading" && (
      <div className="flex items-center justify-center gap-3 rounded-xl border border-slate-200 bg-white p-16 text-slate-500">
        <Loader2 size={18} className="animate-spin" aria-hidden="true" />
        <span className="text-sm font-semibold">Loading…</span>
      </div>
    )}

    {(state === "missing" || state === "denied") && (
      <div className="flex flex-col items-center gap-3 rounded-xl border border-slate-200 bg-white p-16 text-center">
        <FileQuestion size={28} className="text-slate-300" aria-hidden="true" />
        <p className="text-sm font-bold text-slate-700">
          {state === "denied" ? "Not available to you" : missingTitle}
        </p>
        <p className="max-w-md text-sm text-slate-500">
          {state === "denied" ? deniedMessage : missingMessage}
        </p>
      </div>
    )}

    {state === "ready" && children}
  </div>
);

export default RecordPage;
