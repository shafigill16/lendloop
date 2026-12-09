import type { DateOnly } from "./dates";

export type Availability =
  | { kind: "available" }
  | { kind: "on_loan"; until: DateOnly; overdue: boolean }
  | { kind: "booked"; from: DateOnly };

// `active` is the tool's approved loans that have not been returned. A loan that has started
// (on or before today) means the tool is out, and it stays out past its end date until it is
// marked returned, which is what `overdue` says. If more than one has started, the earliest is
// reported, so a loan nobody returned is never hidden behind the one that follows it. With
// none started, the earliest loan still to come is the booking.
export function computeAvailability(
  active: Array<{ startDate: DateOnly; endDate: DateOnly }>,
  today: DateOnly,
): Availability {
  let current: (typeof active)[number] | undefined;
  let next: (typeof active)[number] | undefined;
  for (const loan of active) {
    if (loan.startDate <= today) {
      if (!current || loan.startDate < current.startDate) current = loan;
    } else if (!next || loan.startDate < next.startDate) {
      next = loan;
    }
  }
  if (current) {
    return {
      kind: "on_loan",
      until: current.endDate,
      overdue: current.endDate < today,
    };
  }
  if (next) return { kind: "booked", from: next.startDate };
  return { kind: "available" };
}
