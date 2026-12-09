import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { LoanEventType } from "./constants";

// Who is told about each kind of event. The owner hears when someone asks to borrow and when the
// borrower cancels a request or a booking. The borrower hears about everything the owner decides,
// including calling a booking off, and about the listing being taken down under them.
const RECIPIENT: Record<LoanEventType, "owner" | "borrower"> = {
  requested: "owner",
  approved: "borrower",
  declined: "borrower",
  cancelled: "owner",
  called_off: "borrower",
  returned: "borrower",
  listing_removed: "borrower",
};

export function recipientRole(type: LoanEventType): "owner" | "borrower" {
  return RECIPIENT[type];
}

// Queues one notification about a loan. It is written in the same transaction as the change
// it reports, so a change that is rolled back never announces itself, and one that goes through
// always does. The row waits as "pending" until it is sent. It is made from the loan's id and its
// two people alone, so a loan that has only just been inserted need not be read back.
export async function emitLoanEvent(
  ctx: MutationCtx,
  type: LoanEventType,
  loan: Pick<Doc<"loans">, "_id" | "ownerId" | "borrowerId">,
): Promise<Id<"outbox">> {
  const recipientId =
    recipientRole(type) === "owner" ? loan.ownerId : loan.borrowerId;
  return await ctx.db.insert("outbox", {
    // The id the receiving side keeps to recognise a delivery it has already handled.
    eventId: crypto.randomUUID(),
    type,
    loanId: loan._id,
    recipientId,
    status: "pending",
    attempts: 0,
  });
}
