import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";

import { RecordPage } from "../../components/common/RecordPage";
import { SalesBookingDrawer } from "../../components/drawer/SalesBookingDrawer";
import { BookingHistoryDrawer } from "../../components/drawer/BookingHistoryDrawer";
import { salesApi } from "../../services/sales";
import { useSalesStore } from "../../store/salesStore";
import { useUserStore } from "../../store/userStore";
import { canUseSalesDesk } from "../../utils/permissions";
import { SALES_DESK_PATH } from "../../routes/recordPaths";

/**
 * ONE BOOKING, FULL PAGE — the Sales Desk's record view.
 *
 * The desk used to open a booking in a panel over the table. Everything the
 * desk does to a booking happens in that view — pricing, line editing, the PO,
 * allocations, the indent, cancellation — and it was being done in 896px over
 * a list the reader could no longer read. This is the same view given a page.
 *
 * It renders the drawer's own component with `asPage`, so the body, every
 * action and every permission check are literally the same code the panel ran.
 * See components/drawer/DetailSurface.jsx for why it is not a second
 * implementation.
 *
 * THE BOOKING IS ALWAYS RE-READ on arrival, even when the desk's row object is
 * already in the store. The row carries what the LIST endpoint returns; this
 * view needs the whole booking, and a page can be opened from a link hours
 * after the list behind it was loaded.
 */
export const SalesBookingPage = () => {
  const { orderId } = useParams();
  const navigate = useNavigate();
  const { user } = useUserStore();
  const [searchParams, setSearchParams] = useSearchParams();
  const allowed = canUseSalesDesk(user);

  const [state, setState] = useState(allowed ? "loading" : "denied");

  const back = useCallback(() => navigate(SALES_DESK_PATH), [navigate]);

  /*
   * `?editDetails=1&customer=<id>` reopens the Edit Details form with that
   * customer selected. It is how "+ Add Customer" inside that form comes back
   * here after creating one (see BookingDetailsModal, which builds the return
   * URL from the path it was opened on — this one). Read once, then stripped,
   * so a reload does not reopen the form.
   */
  const wantsDetails = searchParams.get("editDetails") === "1";
  const wantedCustomer = searchParams.get("customer");

  useEffect(() => {
    if (!allowed || !orderId) return undefined;
    let live = true;
    setState("loading");

    salesApi.getBooking(orderId)
      .then((booking) => {
        if (!live) return;
        if (!booking) { setState("missing"); return; }
        useSalesStore.setState({
          selected: booking,
          pricing: null,
          detailsIntent: wantsDetails
            ? { orderId: booking.orderId, customerId: wantedCustomer || null }
            : null,
        });
        setState("ready");
      })
      .catch(() => { if (live) setState("missing"); })
      .finally(() => {
        if (!live || !(wantsDetails || wantedCustomer)) return;
        setSearchParams((params) => {
          const next = new URLSearchParams(params);
          ["booking", "editDetails", "customer"].forEach((k) => next.delete(k));
          return next;
        }, { replace: true });
      });

    return () => { live = false; };
    // The query parameters are read once, with the booking they arrived for;
    // stripping them below must not re-run the fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId, allowed]);

  /*
   * Leaving drops the open booking. The store is global and the desk reads
   * `selected` too, so a booking left behind here would reopen as a panel over
   * the desk the next time anything rendered one.
   */
  useEffect(() => () => {
    useSalesStore.setState({ selected: null, pricing: null, detailsIntent: null });
  }, []);

  return (
    <RecordPage
      title={`Booking ${orderId}`}
      subtitle="Pricing, lines, purchase order, allocations and indent for this booking."
      backTo={SALES_DESK_PATH}
      backLabel="Back to Sales Desk"
      state={state}
      missingTitle="Booking not found"
      missingMessage={`No booking ${orderId} could be opened. It may have been removed, or the link may be out of date.`}
      deniedMessage="You do not have permission to view the sales desk."
    >
      <SalesBookingDrawer asPage onClose={back} />
      {/* The booking's whole history, which the record view's own button
          opens. It stays a panel: it is a read-only account of a booking the
          reader is already looking at, not a place of its own. */}
      <BookingHistoryDrawer />
    </RecordPage>
  );
};

export default SalesBookingPage;
