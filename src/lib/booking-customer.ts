/**
 * Public booking page: what may an unauthenticated booking submission
 * change on an EXISTING customer record matched by phone?
 *
 * 2026-12-13 deep test (end-user): the booking action overwrote the
 * stored customer name (and address) with whatever the visitor typed,
 * so anyone who knew a customer's phone number could rename that
 * record from the public /book page. Dedupe by phone is intended;
 * overwriting owner-maintained fields is not.
 *
 * Rule: a public submission may only FILL IN blanks (address when the
 * record has none, phoneNorm backfill). Name is never touched, and an
 * existing address is never replaced. The submitted name/address still
 * land on the created job and the owner notification, so no booking
 * detail is lost.
 */

export interface ExistingBookingCustomer {
  address: string | null;
  phoneNorm: string | null;
}

export interface BookingCustomerUpdate {
  address?: string;
  phoneNorm?: string;
}

export function bookingCustomerUpdate(
  existing: ExistingBookingCustomer,
  submitted: { address: string | null; phoneNorm: string | null },
): BookingCustomerUpdate {
  const update: BookingCustomerUpdate = {};
  if (!existing.address && submitted.address) {
    update.address = submitted.address;
  }
  if (!existing.phoneNorm && submitted.phoneNorm) {
    update.phoneNorm = submitted.phoneNorm;
  }
  return update;
}
