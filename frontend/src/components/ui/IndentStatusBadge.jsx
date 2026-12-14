import { Badge } from "./Badge";

/**
 * Status badge for indents.
 *
 * Deliberately separate from StatusBadge: that one maps 'Pending' onto the order
 * lifecycle and renders it as "PO Received", which is wrong here — an indent's
 * 'Pending' means the quantity is still awaiting stock.
 */
export const IndentStatusBadge = ({ status, className }) => {
  const config = {
    pending: { label: "Awaiting Stock", variant: "warning" },
    "partially confirmed": { label: "Partially Confirmed", variant: "primary" },
    // Closed indents. They reach this badge now that Indent History keeps
    // showing an indent after it is cancelled, and they are `danger` rather
    // than the neutral default: "nothing is owed on this any more" is the one
    // thing a reader must not mistake for an ordinary row.
    // THE TWO CLOSED STATES, AND THEY MUST NOT LOOK ALIKE. Both mean nothing
    // is owed any more, but one is a seven-day deadline nobody acted on and
    // the other is a decision somebody took — different words, different
    // colours, matching the PO Status badge on the other two screens.
    expired: { label: "PO Expired", variant: "warning" },
    cancelled: { label: "Cancelled", variant: "danger" },
  }[(status || "").toLowerCase()] || { label: status || "Unknown", variant: "neutral" };

  return (
    <Badge variant={config.variant} className={className}>
      {config.label}
    </Badge>
  );
};

export default IndentStatusBadge;
