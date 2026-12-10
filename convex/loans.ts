import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import type { LoanStatus } from "./lib/constants";
import {
  checkRequestRange,
  rangesOverlap,
  todayUtc,
  type DateOnly,
} from "./lib/dates";
import { fail } from "./lib/errors";
import { emitLoanEvent } from "./lib/events";
import { userMutation, userQuery } from "./lib/functions";
import { enforceLimit } from "./lib/limits";
import { activeLoans, isLive, pendingRequests } from "./tools";

// What a signed-in member sees of a loan. About the two people on it, it holds a first name and
// nothing else: no email, no surname, no id. `isOwner` and `isBorrower` say which side the viewer
// is on, so a page can show the right buttons without knowing who anyone is.
export type LoanView = {
  _id: Id<"loans">;
  toolId: Id<"tools">;
  toolName: string;
  // The listing has been taken down. Its loans stay in the lists so the history still makes sense.
  toolRemoved: boolean;
  startDate: DateOnly;
  endDate: DateOnly;
  status: LoanStatus;
  // Approved, not returned, and past its last day.
  overdue: boolean;
  // Its first day has come (UTC). Until then an approved loan is only a booking, which either side
  // can still cancel or call off. From then on the tool is out, and the owner marks it returned.
  started: boolean;
  ownerFirstName: string;
  borrowerFirstName: string;
  isOwner: boolean;
  isBorrower: boolean;
  createdAt: number;
};

// Whether the loan's first day has come. `today` is the UTC day, so the server and the screens
// agree on it wherever the two people are.
const hasStarted = (loan: Pick<Doc<"loans">, "startDate">, today: DateOnly) =>
  loan.startDate <= today;

// A loan as `viewer` is allowed to see it. A plain function, not a Convex one, so any module can
// call it with its own query context and every screen shows a loan the same way.
export async function loanView(
  ctx: QueryCtx,
  loan: Doc<"loans">,
  viewer: Doc<"users">,
): Promise<LoanView> {
  const isOwner = loan.ownerId === viewer._id;
  const isBorrower = loan.borrowerId === viewer._id;
  const [tool, owner, borrower] = await Promise.all([
    ctx.db.get(loan.toolId),
    isOwner ? viewer : ctx.db.get(loan.ownerId),
    isBorrower ? viewer : ctx.db.get(loan.borrowerId),
  ]);
  const today = todayUtc(Date.now());
  return {
    _id: loan._id,
    toolId: loan.toolId,
    // A listing whose row has been deleted outright reads the same as one that was taken down.
    toolName: tool?.name ?? "Removed listing",
    toolRemoved: tool === null || !isLive(tool),
    startDate: loan.startDate,
    endDate: loan.endDate,
    status: loan.status,
    overdue:
      loan.status === "approved" &&
      loan.returnedAt === undefined &&
      loan.endDate < today,
    started: hasStarted(loan, today),
    // Someone whose row has been deleted still shows, under a neutral name, instead of breaking
    // the page.
    ownerFirstName: owner?.firstName ?? "Neighbour",
    borrowerFirstName: borrower?.firstName ?? "Neighbour",
    isOwner,
    isBorrower,
    createdAt: loan._creationTime,
  };
}

// How to put it to someone whose action reaches a loan that has already moved on.
const WHERE_IT_STANDS: Record<LoanStatus, string> = {
  requested: "still waiting for an answer",
  approved: "already approved",
  declined: "already declined",
  cancelled: "already cancelled",
  returned: "already returned",
};

// The loan, for the one person who may act on it, while it is in a status the action takes. A
// loan that is not there is NOT_FOUND, the wrong person is FORBIDDEN, and the wrong status is a
// CONFLICT. The person is checked before the status, so someone with no business with a loan
// learns nothing about where it stands.
async function loanToAct(
  ctx: QueryCtx,
  user: Doc<"users">,
  loanId: Id<"loans">,
  as: "owner" | "borrower",
  statuses: readonly LoanStatus[],
): Promise<Doc<"loans">> {
  const loan = await ctx.db.get(loanId);
  if (loan === null) {
    fail("NOT_FOUND", "That request doesn't exist any more.");
  }
  if ((as === "owner" ? loan.ownerId : loan.borrowerId) !== user._id) {
    fail(
      "FORBIDDEN",
      as === "owner"
        ? "Only the owner of the tool can do this."
        : "Only the person who asked to borrow can do this.",
    );
  }
  if (!statuses.includes(loan.status)) {
    fail("CONFLICT", `This request is ${WHERE_IT_STANDS[loan.status]}.`);
  }
  return loan;
}

// Asks to borrow a tool for a range of days. Nothing is held for the borrower yet: the owner
// answers, and only an approval takes the days. Days that an approved loan already holds are
// refused straight away.
export const request = userMutation({
  args: { toolId: v.id("tools"), startDate: v.string(), endDate: v.string() },
  handler: async (ctx, { toolId, startDate, endDate }) => {
    const tool = await ctx.db.get(toolId);
    if (tool === null || !isLive(tool)) {
      fail("NOT_FOUND", "That listing doesn't exist any more.");
    }
    if (tool.ownerId === ctx.user._id) {
      fail("FORBIDDEN", "You can't borrow your own tool.");
    }
    // Calls that skip the date picker send whatever they like, so the days are checked here.
    const problem = checkRequestRange(startDate, endDate, todayUtc(Date.now()));
    if (problem !== null) {
      fail("INVALID_INPUT", problem);
    }

    const wanted = { startDate, endDate };
    const active = await activeLoans(ctx, tool._id);

    // One person does not hold the same tool twice for the same days: not as two requests, and
    // not as a request on top of a loan that was approved and has not come back. This comes
    // first so the borrower's own loan gets the more specific message.
    const theirs = [...(await pendingRequests(ctx, tool._id)), ...active].filter(
      (loan) => loan.borrowerId === ctx.user._id,
    );
    if (theirs.some((loan) => rangesOverlap(loan, wanted))) {
      fail(
        "CONFLICT",
        "You already have a request or a loan for this tool on some of those days.",
      );
    }
    // Days that an approved loan has not given back are taken, whoever has them. A request that
    // is only waiting holds nothing, so two people can still ask for the same days, and approve
    // settles which of them gets them.
    if (active.some((loan) => rangesOverlap(loan, wanted))) {
      fail("CONFLICT", "Those dates are already booked.");
    }
    await enforceLimit(ctx, "requestLoan", ctx.user._id);

    const loanId = await ctx.db.insert("loans", {
      toolId: tool._id,
      ownerId: tool.ownerId,
      borrowerId: ctx.user._id,
      startDate,
      endDate,
      status: "requested",
    });
    await emitLoanEvent(ctx, "requested", {
      _id: loanId,
      toolId: tool._id,
      ownerId: tool.ownerId,
      borrowerId: ctx.user._id,
    });
    return loanId;
  },
});

// The borrower calls their own request off while it is still waiting for an answer, or an
// approved booking before its first day. Once the tool is out, the owner closes the loan by
// marking it returned, so a borrower cannot walk away from it.
export const cancel = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await loanToAct(ctx, ctx.user, loanId, "borrower", [
      "requested",
      "approved",
    ]);
    if (loan.status === "approved" && hasStarted(loan, todayUtc(Date.now()))) {
      fail(
        "CONFLICT",
        "This loan has already started, so it can't be cancelled. The owner marks it returned when the tool is back.",
      );
    }
    await ctx.db.patch(loan._id, {
      status: "cancelled",
      cancelledAt: Date.now(),
    });
    await emitLoanEvent(ctx, "cancelled", loan);
    return null;
  },
});

// The owner says yes. The dates must not be over, and no loan of the tool that was approved and
// has not come back may share a day with them. The check and the write are one transaction, so
// two requests for the same days cannot both be approved.
export const approve = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await loanToAct(ctx, ctx.user, loanId, "owner", ["requested"]);
    if (loan.endDate < todayUtc(Date.now())) {
      fail(
        "CONFLICT",
        "The dates on this request have passed, so it can't be approved.",
      );
    }
    const clash = (await activeLoans(ctx, loan.toolId)).some((other) =>
      rangesOverlap(other, loan),
    );
    if (clash) {
      fail(
        "CONFLICT",
        "You've already approved a loan of this tool that overlaps these dates.",
      );
    }
    await ctx.db.patch(loan._id, { status: "approved", decidedAt: Date.now() });
    await emitLoanEvent(ctx, "approved", loan);
    return null;
  },
});

// The owner says no.
export const decline = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await loanToAct(ctx, ctx.user, loanId, "owner", ["requested"]);
    await ctx.db.patch(loan._id, { status: "declined", decidedAt: Date.now() });
    await emitLoanEvent(ctx, "declined", loan);
    return null;
  },
});

// The owner calls off a booking they approved, before its first day. The days are free again and
// the borrower is told. A loan that has started is not called off: the tool is out, and the owner
// marks it returned when it comes back.
export const callOff = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await loanToAct(ctx, ctx.user, loanId, "owner", ["approved"]);
    if (hasStarted(loan, todayUtc(Date.now()))) {
      fail(
        "CONFLICT",
        "This loan has already started, so it can't be called off. Mark it returned when the tool is back.",
      );
    }
    await ctx.db.patch(loan._id, {
      status: "cancelled",
      cancelledAt: Date.now(),
    });
    await emitLoanEvent(ctx, "called_off", loan);
    return null;
  },
});

// The owner confirms the tool is back, so a borrower cannot close a loan early. This frees the
// tool, even if its listing has been taken down since. Only a loan that has started has gone out
// to come back: before that it is a booking, and the owner calls it off instead. The borrower is
// sent a receipt, so this is not something to do by mistake.
export const markReturned = userMutation({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await loanToAct(ctx, ctx.user, loanId, "owner", ["approved"]);
    if (!hasStarted(loan, todayUtc(Date.now()))) {
      fail("CONFLICT", "This loan hasn't started yet. Call it off instead.");
    }
    await ctx.db.patch(loan._id, { status: "returned", returnedAt: Date.now() });
    await emitLoanEvent(ctx, "returned", loan);
    return null;
  },
});

// What the caller has asked to borrow, newest first.
export const myRequests = userQuery({
  args: {},
  handler: async (ctx) => {
    const loans = await ctx.db
      .query("loans")
      .withIndex("by_borrower", (q) => q.eq("borrowerId", ctx.user._id))
      .order("desc")
      .collect();
    return await Promise.all(
      loans.map((loan) => loanView(ctx, loan, ctx.user)),
    );
  },
});

// What other people have asked to borrow from the caller. Requests still waiting for an answer
// come first, since that is where the owner has something to do. Each group is newest first.
export const incoming = userQuery({
  args: {},
  handler: async (ctx) => {
    const loans = await ctx.db
      .query("loans")
      .withIndex("by_owner", (q) => q.eq("ownerId", ctx.user._id))
      .order("desc")
      .collect();
    const waiting = loans.filter((loan) => loan.status === "requested");
    const settled = loans.filter((loan) => loan.status !== "requested");
    return await Promise.all(
      [...waiting, ...settled].map((loan) => loanView(ctx, loan, ctx.user)),
    );
  },
});

// Who may see a loan: the two people on it, and admins. Everything that is about one loan alone
// (the loan itself, its timeline of emails) goes by this, so they are never seen by different people.
export function canSeeLoan(loan: Doc<"loans">, viewer: Doc<"users">): boolean {
  return (
    loan.ownerId === viewer._id ||
    loan.borrowerId === viewer._id ||
    viewer.role === "admin"
  );
}

// One loan, for the two people on it and for an admin. Anyone else gets null, the same as for a
// loan that does not exist, so the answer says nothing about which ids are real.
export const get = userQuery({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }) => {
    const loan = await ctx.db.get(loanId);
    if (loan === null || !canSeeLoan(loan, ctx.user)) return null;
    return await loanView(ctx, loan, ctx.user);
  },
});
