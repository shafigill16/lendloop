import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { queueDelivery } from "../outbox";
import type { LoanEventType } from "./constants";

// Who is told about each kind of event. The owner hears when someone asks to borrow, when the
// borrower cancels a request or a booking, and when an admin takes their listing down. The
// borrower hears about everything the owner decides, including calling a booking off, and about the
// listing being taken down under them.
const RECIPIENT: Record<LoanEventType, "owner" | "borrower"> = {
  requested: "owner",
  approved: "borrower",
  declined: "borrower",
  cancelled: "owner",
  called_off: "borrower",
  returned: "borrower",
  listing_removed: "borrower",
  listing_taken_down: "owner",
};

export function recipientRole(type: LoanEventType): "owner" | "borrower" {
  return RECIPIENT[type];
}

// Queues one notification about a loan. It is written in the same transaction as the change
// it reports, and so is the scheduled run that sends it, so a change that is rolled back never
// announces itself, and one that goes through always does. The row waits as "pending" until it is
// sent. It is made from the loan's id, its tool and its two people alone, so a loan that has only
// just been inserted need not be read back.
export async function emitLoanEvent(
  ctx: MutationCtx,
  type: LoanEventType,
  loan: Pick<Doc<"loans">, "_id" | "toolId" | "ownerId" | "borrowerId">,
): Promise<Id<"outbox">> {
  const recipientId =
    recipientRole(type) === "owner" ? loan.ownerId : loan.borrowerId;
  const outboxId = await ctx.db.insert("outbox", {
    // The id the receiving side keeps to recognise a delivery it has already handled.
    eventId: crypto.randomUUID(),
    type,
    loanId: loan._id,
    // Kept on the row so the email can name the tool without a trip through the loan.
    toolId: loan.toolId,
    recipientId,
    status: "pending",
    attempts: 0,
  });
  await queueDelivery(ctx, outboxId);
  return outboxId;
}

// Queues the one notification that is about a listing and no loan: an admin has taken it down, and
// its owner is told. Written, and scheduled, in the same transaction as the removal, like the loan
// events, and with a tool and no loan on the row.
export async function emitToolEvent(
  ctx: MutationCtx,
  type: "listing_taken_down",
  tool: Doc<"tools">,
): Promise<Id<"outbox">> {
  const outboxId = await ctx.db.insert("outbox", {
    eventId: crypto.randomUUID(),
    type,
    toolId: tool._id,
    // The owner, who is the one recipientRole names for this event.
    recipientId: tool.ownerId,
    status: "pending",
    attempts: 0,
  });
  await queueDelivery(ctx, outboxId);
  return outboxId;
}
