/**
 * TATA CUSTOMERS — the third customerCategory, alongside MSIL and Customer.
 *
 * One predicate, read from `customerCategory` exactly the way utils/msilSupply.js
 * reads MSIL, so a Tata account is recognised the same way everywhere: the Sales
 * Desk, the partial-picklist service, and the booking drawer all ask this
 * question and none of them re-derive it.
 *
 * Mutually exclusive with MSIL by construction — a user document carries one
 * `customerCategory`, never both — so nothing has to guard against an account
 * being treated as both at once.
 */
export const isTataCustomer = (customer) => String(customer?.customerCategory ?? '').trim().toUpperCase() === 'TATA';

export default { isTataCustomer };
