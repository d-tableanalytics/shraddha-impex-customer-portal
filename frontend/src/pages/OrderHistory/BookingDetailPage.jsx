import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { RecordPage } from "../../components/common/RecordPage";
import { OrderDrawer } from "../../components/drawer/OrderDrawer";
import { useOrderHistoryStore } from "../../store/orderHistoryStore";
import { ORDER_HISTORY_PATH } from "../../routes/recordPaths";

/**
 * ONE BOOKING, FULL PAGE — Booking History's record view.
 *
 * The same component the side panel rendered, given a page instead (see
 * components/drawer/DetailSurface.jsx). Nothing about what a reader may do to
 * the booking changes: the drawer's own permission checks and status gates are
 * the code that runs.
 *
 * THE BOOKING COMES FROM THE LIST the store already holds, because that is
 * what a Booking History booking IS: `ordersApi.getAll` returns the SKU rows
 * grouped into bookings, and there is no single-booking endpoint that returns
 * that shape. `ensureOrders` reuses a recent list and loads one otherwise, so
 * a bookmark works and a return from this page does not re-read anything.
 */
export const BookingDetailPage = () => {
  const { orderNumber } = useParams();
  const navigate = useNavigate();
  const ensureOrders = useOrderHistoryStore((s) => s.ensureOrders);
  const [state, setState] = useState("loading");

  const back = useCallback(() => navigate(ORDER_HISTORY_PATH), [navigate]);

  useEffect(() => {
    let live = true;
    setState("loading");

    Promise.resolve(ensureOrders())
      .then(() => {
        if (!live) return;
        const found = useOrderHistoryStore.getState().allOrders
          .find((o) => o.orderNumber === orderNumber);
        useOrderHistoryStore.setState({ selectedOrder: found || null });
        setState(found ? "ready" : "missing");
      })
      .catch(() => { if (live) setState("missing"); });

    return () => { live = false; };
  }, [orderNumber, ensureOrders]);

  /* The store is global: a booking left selected here would reopen as a panel
     over the list the next time Booking History rendered one. */
  useEffect(() => () => useOrderHistoryStore.setState({ selectedOrder: null }), []);

  return (
    <RecordPage
      title={`Booking ${orderNumber}`}
      subtitle="Everything recorded against this booking: items, purchase order, status and timeline."
      backTo={ORDER_HISTORY_PATH}
      backLabel="Back to Booking History"
      state={state}
      missingTitle="Booking not found"
      missingMessage={`No booking ${orderNumber} is visible to you. It may have been removed, or the link may be out of date.`}
    >
      <OrderDrawer asPage onClose={back} />
    </RecordPage>
  );
};

export default BookingDetailPage;
