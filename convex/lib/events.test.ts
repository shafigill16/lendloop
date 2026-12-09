import { expect, test } from "vitest";
import { initTest } from "../test.setup";
import { signUp } from "../test.helpers";
import { LOAN_EVENT_TYPES, type LoanEventType } from "./constants";
import { emitLoanEvent, emitToolEvent, recipientRole } from "./events";

// Who hears about each kind of event, written out in full so the tests do not lean on the
// code they check: the owner is told of a request, of the borrower cancelling, and of an admin
// taking their listing down; the borrower of everything the owner decides or does to a booking or
// to the listing.
const TOLD: Record<LoanEventType, "owner" | "borrower"> = {
  requested: "owner",
  approved: "borrower",
  declined: "borrower",
  cancelled: "owner",
  called_off: "borrower",
  returned: "borrower",
  listing_removed: "borrower",
  listing_taken_down: "owner",
};

test("recipientRole follows the table", () => {
  // Built from the list of event types, so a ninth type fails here until it is decided.
  const actual = Object.fromEntries(
    LOAN_EVENT_TYPES.map((type) => [type, recipientRole(type)]),
  );
  expect(actual).toEqual(TOLD);
});

// An owner, a borrower, the owner's tool and one loan of it between them.
async function oneLoan() {
  const t = initTest();
  const owner = await signUp(t, { subject: "user_ada", name: "Ada Lovelace" });
  const borrower = await signUp(t, { subject: "user_bob", name: "Bob Stone" });
  const { tool, loan } = await t.run(async (ctx) => {
    const toolId = await ctx.db.insert("tools", {
      ownerId: owner.userId,
      name: "Cordless drill",
      category: "power-tools",
      condition: "good",
      description: "",
    });
    const loanId = await ctx.db.insert("loans", {
      toolId,
      ownerId: owner.userId,
      borrowerId: borrower.userId,
      startDate: "2026-12-11",
      endDate: "2026-12-12",
      status: "requested",
    });
    const tool = await ctx.db.get(toolId);
    const loan = await ctx.db.get(loanId);
    if (tool === null || loan === null) {
      throw new Error("the tool and the loan were just inserted");
    }
    return { tool, loan };
  });
  return { t, owner, borrower, tool, loan };
}

test.each(LOAN_EVENT_TYPES)(
  "emitLoanEvent queues one pending %s row for the right person",
  async (type) => {
    const { t, owner, borrower, loan } = await oneLoan();

    const outboxId = await t.run((ctx) => emitLoanEvent(ctx, type, loan));

    const rows = await t.run((ctx) => ctx.db.query("outbox").collect());
    expect(rows).toHaveLength(1);
    // The row names the loan and its tool, so the email can be made without a second look at the
    // loan to find the tool.
    expect(rows[0]).toMatchObject({
      _id: outboxId,
      type,
      loanId: loan._id,
      toolId: loan.toolId,
      recipientId: TOLD[type] === "owner" ? owner.userId : borrower.userId,
      status: "pending",
      attempts: 0,
    });
    expect(rows[0].lastError).toBeUndefined();
  },
);

// A loan that has only just been inserted need not be read back: its id, its tool and its two
// people are all an event is made from.
test("emitLoanEvent needs only the loan's id, its tool and the two people on it", async () => {
  const { t, owner, borrower, loan } = await oneLoan();

  await t.run((ctx) =>
    emitLoanEvent(ctx, "requested", {
      _id: loan._id,
      toolId: loan.toolId,
      ownerId: loan.ownerId,
      borrowerId: loan.borrowerId,
    }),
  );

  const rows = await t.run((ctx) => ctx.db.query("outbox").collect());
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    type: "requested",
    loanId: loan._id,
    toolId: loan.toolId,
    recipientId: owner.userId,
  });
  expect(rows[0].recipientId).not.toBe(borrower.userId);
});

// The takedown notice is about a listing, not a loan: a listing nobody has asked for gets one too.
test("emitToolEvent queues one pending listing_taken_down row for the owner, with a tool and no loan", async () => {
  const { t, owner, tool } = await oneLoan();

  const outboxId = await t.run((ctx) =>
    emitToolEvent(ctx, "listing_taken_down", tool),
  );

  const rows = await t.run((ctx) => ctx.db.query("outbox").collect());
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    _id: outboxId,
    type: "listing_taken_down",
    toolId: tool._id,
    recipientId: owner.userId,
    status: "pending",
    attempts: 0,
  });
  expect(rows[0]).not.toHaveProperty("loanId");
  expect(rows[0].lastError).toBeUndefined();
});

test("every event gets its own id, in UUID form", async () => {
  const { t, tool, loan } = await oneLoan();

  await t.run(async (ctx) => {
    await emitLoanEvent(ctx, "requested", loan);
    await emitLoanEvent(ctx, "requested", loan);
    await emitToolEvent(ctx, "listing_taken_down", tool);
  });

  const rows = await t.run((ctx) => ctx.db.query("outbox").collect());
  const ids = rows.map((row) => row.eventId);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(3);
  for (const id of ids) {
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  }
});
