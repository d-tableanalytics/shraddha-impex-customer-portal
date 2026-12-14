import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { RecordPage } from "../../components/common/RecordPage";
import { IndentDrawer } from "../../components/drawer/IndentDrawer";
import { useIndentHistoryStore } from "../../store/indentHistoryStore";
import { INDENT_HISTORY_PATH } from "../../routes/recordPaths";

/**
 * ONE INDENT, FULL PAGE — Indent History's record view.
 *
 * As BookingDetailPage, and for the same reasons. An indent is likewise a
 * GROUP the store builds out of the pending-reservations list (groupIndents),
 * not a document the server serves on its own, so the page asks the store for
 * its list and finds the group in it.
 */
export const IndentDetailPage = () => {
  const { indentNumber } = useParams();
  const navigate = useNavigate();
  const ensureIndents = useIndentHistoryStore((s) => s.ensureIndents);
  const [state, setState] = useState("loading");

  const back = useCallback(() => navigate(INDENT_HISTORY_PATH), [navigate]);

  useEffect(() => {
    let live = true;
    setState("loading");

    Promise.resolve(ensureIndents())
      .then(() => {
        if (!live) return;
        const found = useIndentHistoryStore.getState().allIndents
          .find((i) => i.indentNumber === indentNumber);
        useIndentHistoryStore.setState({ selectedIndent: found || null });
        setState(found ? "ready" : "missing");
      })
      .catch(() => { if (live) setState("missing"); });

    return () => { live = false; };
  }, [indentNumber, ensureIndents]);

  useEffect(() => () => useIndentHistoryStore.setState({ selectedIndent: null }), []);

  return (
    <RecordPage
      title={`Indent ${indentNumber}`}
      subtitle="Lines, quantities, stock position and schedule for this indent."
      backTo={INDENT_HISTORY_PATH}
      backLabel="Back to Indent History"
      state={state}
      missingTitle="Indent not found"
      missingMessage={`No indent ${indentNumber} is visible to you. It may have been removed, or the link may be out of date.`}
    >
      <IndentDrawer asPage onClose={back} />
    </RecordPage>
  );
};

export default IndentDetailPage;
