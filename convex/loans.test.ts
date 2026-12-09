import type { WithoutSystemFields } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { addDays, checkRequestRange } from "./lib/dates";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, signUp, type Tester } from "./test.helpers";
import { cancelPendingRequests } from "./tools";

// Every test starts at noon UTC on 10 December 2026, so "today" is 2026-12-10. The clock is frozen
// so the dates below stay put, and so the rate limiter's hourly window cannot roll over mid-test.
const NOW = "2026-12-10T12:00:00Z";
const TODAY = "2026-12-10";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

const ADA = {
  subject: "user_ada",
  name: "Ada Lovelace",
  givenName: "Ada",
  email: "ada@example.com",
};
const BOB = {
  subject: "user_bob",
  name: "Bob Stone",
  givenName: "Bob",
  email: "bob@example.com",
};
const CLEO = {
  subject: "user_cleo",
  name: "Cleo Park",
  givenName: "Cleo",
  email: "cleo@example.com",
};
const ROOT = { subject: "user_root", name: "Root Admin" };

// What the listing form sends.
const DRILL = {
  name: "Cordless drill",
  category: "power-tools",
  condition: "good",
  description: "18V with two batteries.",
} as const;

type Person = Awaited<ReturnType<typeof signUp>>;
type LoanFields = Partial<WithoutSystemFields<Doc<"loans">>>;

// Ada lists a drill. Bob and Cleo are signed up and can borrow it.
async function board() {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const cleo = await signUp(t, CLEO);
  const toolId = await ada.as.mutation(api.tools.create, DRILL);
  return { t, ada, bob, cleo, toolId };
}

async function admin(t: Tester) {
  const root = await signUp(t, ROOT);
  await makeAdmin(t, root.userId);
  return root;
}

const ask = (
  who: Person,
  toolId: Id<"tools">,
  startDate: string,
  endDate: string,
) => who.as.mutation(api.loans.request, { toolId, startDate, endDate });

// The five things a person can do to a loan once it exists, so the tests that loop over them
// read the same.
const ACTIONS = {
  cancel: (who: Person, loanId: Id<"loans">) =>
    who.as.mutation(api.loans.cancel, { loanId }),
  approve: (who: Person, loanId: Id<"loans">) =>
    who.as.mutation(api.loans.approve, { loanId }),
  decline: (who: Person, loanId: Id<"loans">) =>
    who.as.mutation(api.loans.decline, { loanId }),
  callOff: (who: Person, loanId: Id<"loans">) =>
    who.as.mutation(api.loans.callOff, { loanId }),
  markReturned: (who: Person, loanId: Id<"loans">) =>
    who.as.mutation(api.loans.markReturned, { loanId }),
};

// Listings and loans are put straight into their tables where a test needs a state the API would
// not lead to, or does not want to depend on how a loan comes to exist.
function insertTool(
  t: Tester,
  ownerId: Id<"users">,
  fields: Partial<WithoutSystemFields<Doc<"tools">>> = {},
) {
  return t.run((ctx) =>
    ctx.db.insert("tools", {
      ownerId,
      name: DRILL.name,
      category: DRILL.category,
      condition: DRILL.condition,
      description: DRILL.description,
      ...fields,
    }),
  );
}

function insertLoan(
  t: Tester,
  fields: Pick<Doc<"loans">, "toolId" | "ownerId" | "borrowerId"> & LoanFields,
) {
  return t.run((ctx) =>
    ctx.db.insert("loans", {
      startDate: "2026-12-10",
      endDate: "2026-12-12",
      status: "requested",
      ...fields,
    }),
  );
}

const loanRow = (t: Tester, loanId: Id<"loans">) =>
  t.run((ctx) => ctx.db.get(loanId));
const allLoans = (t: Tester) => t.run((ctx) => ctx.db.query("loans").collect());
const outbox = (t: Tester) => t.run((ctx) => ctx.db.query("outbox").collect());
const statusOf = async (t: Tester, loanId: Id<"loans">) =>
  (await loanRow(t, loanId))?.status;
const ids = (views: Array<{ _id: Id<"loans"> }>) => views.map((v) => v._id);

// A mutation's own clock can sit a millisecond past the frozen one, so a time it writes is checked
// to the second. `at` is the moment the clock was set to, for a test that moves it.
function expectJustNow(ms: number | undefined, at = NOW) {
  expect(ms).toBeGreaterThanOrEqual(Date.parse(at));
  expect(ms).toBeLessThan(Date.parse(at) + 1000);
}

// Every field a member gets about a loan. Nothing else may be added without a decision: the ids
// of the people, their emails and their surnames stay out of it.
const LOAN_VIEW_KEYS = [
  "_id",
  "toolId",
  "toolName",
  "toolRemoved",
  "startDate",
  "endDate",
  "status",
  "overdue",
  "started",
  "ownerFirstName",
  "borrowerFirstName",
  "isOwner",
  "isBorrower",
  "createdAt",
];

// ---- the life of a loan -----------------------------------------------------------------

test("borrower requests, owner approves, owner marks returned; one outbox event per step with the right recipient", async () => {
  const { t, ada, bob, toolId } = await board();
  const availability = async () =>
    (await bob.as.query(api.tools.get, { toolId }))?.availability;

  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-13");

  // Asked, and nothing decided yet. Asking takes nothing off the shelf.
  const asked = await loanRow(t, loanId);
  expect(asked).toMatchObject({
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
    startDate: "2026-12-11",
    endDate: "2026-12-13",
    status: "requested",
  });
  expect(asked).not.toHaveProperty("decidedAt");
  expect(asked).not.toHaveProperty("returnedAt");
  expect(await availability()).toEqual({ kind: "available" });

  // Approved: the tool is booked from the first day.
  expect(await ACTIONS.approve(ada, loanId)).toBeNull();
  const approved = await loanRow(t, loanId);
  expect(approved).toMatchObject({ status: "approved" });
  expectJustNow(approved?.decidedAt);
  expect(approved).not.toHaveProperty("returnedAt");
  expect(await availability()).toEqual({ kind: "booked", from: "2026-12-11" });

  // Returned: the tool is back on the shelf. It could only go out on the first day.
  const firstDay = "2026-12-11T09:00:00Z";
  vi.setSystemTime(new Date(firstDay));
  expect(await ACTIONS.markReturned(ada, loanId)).toBeNull();
  const back = await loanRow(t, loanId);
  expect(back).toMatchObject({ status: "returned" });
  expectJustNow(back?.returnedAt, firstDay);
  expect(await availability()).toEqual({ kind: "available" });

  // One event per step, told to the right person, in the order it happened.
  expect(
    (await outbox(t)).map((e) => [
      e.type,
      e.recipientId,
      e.loanId,
      e.status,
      e.attempts,
    ]),
  ).toEqual([
    ["requested", ada.userId, loanId, "pending", 0],
    ["approved", bob.userId, loanId, "pending", 0],
    ["returned", bob.userId, loanId, "pending", 0],
  ]);
});

test("decline turns the request down, records when, and tells the borrower", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-13");

  expect(await ACTIONS.decline(ada, loanId)).toBeNull();

  const row = await loanRow(t, loanId);
  expect(row).toMatchObject({ status: "declined" });
  expectJustNow(row?.decidedAt);
  expect(row).not.toHaveProperty("returnedAt");
  expect((await outbox(t)).map((e) => [e.type, e.recipientId])).toEqual([
    ["requested", ada.userId],
    ["declined", bob.userId],
  ]);

  // It is settled: it cannot be approved afterwards, and the tool was never held.
  await expectFail(ACTIONS.approve(ada, loanId), "CONFLICT");
  expect((await bob.as.query(api.tools.get, { toolId }))?.availability).toEqual(
    { kind: "available" },
  );
});

// ---- request ----------------------------------------------------------------------------

test("owner cannot request own tool", async () => {
  const { t, ada, toolId } = await board();

  await expectFail(ask(ada, toolId, "2026-12-11", "2026-12-12"), "FORBIDDEN");

  expect(await allLoans(t)).toEqual([]);
  expect(await outbox(t)).toEqual([]);
});

test("a listing that is removed or missing cannot be requested", async () => {
  const { t, ada, bob } = await board();
  const removed = await insertTool(t, ada.userId, {
    removedAt: Date.now(),
    removedBy: ada.userId,
  });
  const missing = await insertTool(t, ada.userId);
  await t.run((ctx) => ctx.db.delete(missing));

  for (const toolId of [removed, missing]) {
    await expectFail(ask(bob, toolId, "2026-12-11", "2026-12-12"), "NOT_FOUND");
  }
  expect(await allLoans(t)).toEqual([]);
  expect(await outbox(t)).toEqual([]);
});

test("past start, end before start, over 30 days are refused", async () => {
  const { t, bob, toolId } = await board();
  const refused = [
    ["2026-12-09", "2026-12-12"], // starts yesterday
    ["2026-12-14", "2026-12-12"], // ends before it starts
    ["2026-12-11", "2027-01-10"], // 31 days, both ends counted
  ] as const;

  for (const [start, end] of refused) {
    const message = await expectFail(
      ask(bob, toolId, start, end),
      "INVALID_INPUT",
    );
    // The borrower is told why, in the date check's own words.
    expect(message).toBe(checkRequestRange(start, end, TODAY));
  }
  expect(await allLoans(t)).toEqual([]);
  expect(await outbox(t)).toEqual([]);
});

test("request accepts a start up to 365 days from today and refuses a day later", async () => {
  const { t, bob, toolId } = await board();
  const last = addDays(TODAY, 365);
  const tooFar = addDays(TODAY, 366);

  await ask(bob, toolId, last, last);
  const message = await expectFail(ask(bob, toolId, tooFar, tooFar), "INVALID_INPUT");

  // The borrower is told why, in the date check's own words.
  expect(message).toBe(checkRequestRange(tooFar, tooFar, TODAY));
  expect(message).toMatch(/365 days from today/);
  expect(await allLoans(t)).toHaveLength(1);
});

test("request accepts a loan that starts today and one of exactly 30 days", async () => {
  const { t, bob, cleo, toolId } = await board();

  // Two people, so the two asks cannot clash with each other.
  await ask(bob, toolId, TODAY, TODAY);
  await ask(cleo, toolId, "2026-12-11", "2027-01-09");

  expect(await allLoans(t)).toHaveLength(2);
});

const NOT_DATES = [
  { what: "words", start: "tomorrow", end: "next week" },
  { what: "a day that does not exist", start: "2026-02-30", end: "2026-12-12" },
  { what: "a month that does not exist", start: "2026-13-01", end: "2026-12-12" },
  { what: "a day written without its zero", start: "2026-12-1", end: "2026-12-12" },
  { what: "a date with a time on it", start: "2026-12-11T09:00:00Z", end: "2026-12-12" },
  { what: "an empty end", start: "2026-12-11", end: "" },
  { what: "spaces around a date", start: " 2026-12-11", end: "2026-12-12" },
];

test.each(NOT_DATES)(
  "request refuses $what where a date belongs",
  async ({ start, end }) => {
    const { t, bob, toolId } = await board();

    // Calls that skip the date picker send whatever they like.
    await expectFail(ask(bob, toolId, start, end), "INVALID_INPUT");

    expect(await allLoans(t)).toEqual([]);
  },
);

test("request refuses dates that overlap the borrower's own request on the tool", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const fork = await insertTool(t, ada.userId, {
    name: "Garden fork",
    category: "garden",
  });
  await ask(bob, toolId, "2026-12-11", "2026-12-13");

  // Any shared day clashes, the first and the last included.
  const clashes = [
    ["2026-12-11", "2026-12-13"], // the same days
    ["2026-12-13", "2026-12-15"], // shares the last day
    ["2026-12-10", "2026-12-11"], // shares the first day
    ["2026-12-12", "2026-12-12"], // inside
    ["2026-12-10", "2026-12-20"], // around
  ] as const;
  for (const [start, end] of clashes) {
    await expectFail(ask(bob, toolId, start, end), "CONFLICT");
  }
  expect(await allLoans(t)).toHaveLength(1);

  // The day after, another tool, or another person: no clash.
  await ask(bob, toolId, "2026-12-14", "2026-12-15");
  await ask(bob, fork, "2026-12-11", "2026-12-13");
  await ask(cleo, toolId, "2026-12-11", "2026-12-13");
  expect(await allLoans(t)).toHaveLength(4);
});

test("an approved loan of the borrower's blocks overlapping asks until it is returned", async () => {
  const { ada, bob, toolId } = await board();
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-13");
  await ACTIONS.approve(ada, loanId);

  // Bob is told about his own loan, not only that the days are taken.
  const message = await expectFail(
    ask(bob, toolId, "2026-12-12", "2026-12-12"),
    "CONFLICT",
  );
  expect(message).toMatch(/You already have/);

  // Once the tool has gone out and come back, the days are Bob's to ask for again.
  vi.setSystemTime(new Date("2026-12-11T09:00:00Z"));
  await ACTIONS.markReturned(ada, loanId);
  await ask(bob, toolId, "2026-12-12", "2026-12-12");
});

test("request refuses days that another person's approved loan already covers", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const fork = await insertTool(t, ada.userId, { name: "Garden fork" });
  const bobs = await ask(bob, toolId, "2026-12-11", "2026-12-14");
  // Bob's request is only waiting, so it holds nothing: Cleo may still ask for the same days.
  const early = await ask(cleo, toolId, "2026-12-11", "2026-12-14");
  await ACTIONS.cancel(cleo, early);
  await ACTIONS.approve(ada, bobs);
  const told = await outbox(t);

  // Once it is approved the days are taken, and any shared day counts, the first and the last
  // included.
  const taken = [
    ["2026-12-11", "2026-12-14"], // the same days
    ["2026-12-14", "2026-12-16"], // shares the last day
    ["2026-12-10", "2026-12-11"], // shares the first day
    ["2026-12-12", "2026-12-12"], // inside
    ["2026-12-10", "2026-12-20"], // around
  ] as const;
  for (const [start, end] of taken) {
    const message = await expectFail(
      ask(cleo, toolId, start, end),
      "CONFLICT",
    );
    expect(message).toMatch(/already booked/);
  }
  // The refused asks left nothing behind: no loan, and the owner was told nothing.
  expect(await allLoans(t)).toHaveLength(2);
  expect(await outbox(t)).toEqual(told);

  // The days either side, the same days on another tool, and the same days once Bob has brought
  // the drill back, are all free.
  await ask(cleo, toolId, TODAY, TODAY);
  await ask(cleo, toolId, "2026-12-15", "2026-12-16");
  await ask(cleo, fork, "2026-12-11", "2026-12-14");
  vi.setSystemTime(new Date("2026-12-11T09:00:00Z"));
  await ACTIONS.markReturned(ada, bobs);
  await ask(cleo, toolId, "2026-12-11", "2026-12-14");
  expect(await allLoans(t)).toHaveLength(6);
});

test("a request that was cancelled or declined does not block asking again for the same days", async () => {
  const { t, ada, bob, toolId } = await board();

  const first = await ask(bob, toolId, "2026-12-11", "2026-12-13");
  await ACTIONS.cancel(bob, first);
  const second = await ask(bob, toolId, "2026-12-11", "2026-12-13");
  await ACTIONS.decline(ada, second);
  const third = await ask(bob, toolId, "2026-12-11", "2026-12-13");

  expect(
    await Promise.all([first, second, third].map((id) => statusOf(t, id))),
  ).toEqual(["cancelled", "declined", "requested"]);
});

test("request is rate limited at 20 per hour", async () => {
  const { t, bob, cleo, toolId } = await board();
  // One-day loans on 20 different days, so none of them clashes with another.
  const day = (n: number) => addDays("2026-12-11", n);

  await ask(bob, toolId, day(0), day(0));
  // Refused asks do not use up any of the allowance.
  await expectFail(ask(bob, toolId, day(0), day(0)), "CONFLICT");
  await expectFail(ask(bob, toolId, "2026-12-01", day(5)), "INVALID_INPUT");
  for (let n = 1; n < 20; n++) {
    await ask(bob, toolId, day(n), day(n));
  }

  const message = await expectFail(
    ask(bob, toolId, day(20), day(20)),
    "RATE_LIMITED",
  );
  expect(message).toMatch(/Try again in \d+ minutes?\./);
  // The refused ask left nothing behind, not even an announcement.
  expect(await allLoans(t)).toHaveLength(20);
  expect(await outbox(t)).toHaveLength(20);

  // The allowance is per person.
  await ask(cleo, toolId, day(0), day(0));
});

// ---- approve ----------------------------------------------------------------------------

test("approving an overlapping request fails; the first stays approved", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const bobs = await ask(bob, toolId, "2026-12-11", "2026-12-14");
  // Shares the 14th, Bob's last day. Two people may ask for the same days; only one can have them.
  const cleos = await ask(cleo, toolId, "2026-12-14", "2026-12-16");
  await ACTIONS.approve(ada, bobs);

  await expectFail(ACTIONS.approve(ada, cleos), "CONFLICT");

  expect(await statusOf(t, bobs)).toBe("approved");
  const refused = await loanRow(t, cleos);
  expect(refused).toMatchObject({ status: "requested" });
  expect(refused).not.toHaveProperty("decidedAt");
  // The failed approval told nobody anything.
  expect((await outbox(t)).map((e) => e.type)).toEqual([
    "requested",
    "requested",
    "approved",
  ]);

  // The day after Bob's loan is free, so a request that starts there can be approved.
  await ACTIONS.decline(ada, cleos);
  const next = await ask(cleo, toolId, "2026-12-15", "2026-12-16");
  await ACTIONS.approve(ada, next);
  expect(await statusOf(t, next)).toBe("approved");
});

test("a returned loan no longer blocks approval, and a loan on another tool never does", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const fork = await insertTool(t, ada.userId, { name: "Garden fork" });
  const first = await ask(bob, toolId, "2026-12-11", "2026-12-14");
  const second = await ask(cleo, toolId, "2026-12-12", "2026-12-13");
  const elsewhere = await ask(cleo, fork, "2026-12-12", "2026-12-13");

  await ACTIONS.approve(ada, first);
  // The same days on a different tool are nobody's business.
  await ACTIONS.approve(ada, elsewhere);
  await expectFail(ACTIONS.approve(ada, second), "CONFLICT");

  // Once Bob has brought the drill back, its days are free again.
  vi.setSystemTime(new Date("2026-12-11T09:00:00Z"));
  await ACTIONS.markReturned(ada, first);
  await ACTIONS.approve(ada, second);

  expect(
    await Promise.all([first, second, elsewhere].map((id) => statusOf(t, id))),
  ).toEqual(["returned", "approved", "approved"]);
});

test("approving a request whose dates have passed fails", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-12");

  // Nobody answered, and now it is the 13th.
  vi.setSystemTime(new Date("2026-12-13T09:00:00Z"));
  const message = await expectFail(ACTIONS.approve(ada, loanId), "CONFLICT");

  expect(message).toMatch(/passed/);
  expect(await loanRow(t, loanId)).toMatchObject({ status: "requested" });
  expect((await outbox(t)).map((e) => e.type)).toEqual(["requested"]);
  // The owner can still clear it away.
  await ACTIONS.decline(ada, loanId);
  expect(await statusOf(t, loanId)).toBe("declined");
});

test("a request can be approved up to and including its last day, even once it has started", async () => {
  const { t, ada, bob, toolId } = await board();
  // Started yesterday and ends today.
  const loanId = await insertLoan(t, {
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
    startDate: "2026-12-09",
    endDate: TODAY,
  });

  await ACTIONS.approve(ada, loanId);

  expect(await statusOf(t, loanId)).toBe("approved");
});

// ---- who may do what --------------------------------------------------------------------

test("only the owner approves, declines, calls off or marks returned", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const root = await admin(t);
  const waiting = await ask(bob, toolId, "2026-12-11", "2026-12-12");
  const out = await ask(bob, toolId, "2026-12-14", "2026-12-15");
  await ACTIONS.approve(ada, out);
  const told = await outbox(t);

  // The borrower, a stranger and an admin who is not the owner are all refused.
  for (const who of [bob, cleo, root]) {
    await expectFail(ACTIONS.approve(who, waiting), "FORBIDDEN");
    await expectFail(ACTIONS.decline(who, waiting), "FORBIDDEN");
    await expectFail(ACTIONS.callOff(who, out), "FORBIDDEN");
    await expectFail(ACTIONS.markReturned(who, out), "FORBIDDEN");
  }
  // The person is checked before the status, so a stranger learns nothing about where it stands.
  await expectFail(ACTIONS.approve(bob, out), "FORBIDDEN");

  expect(await statusOf(t, waiting)).toBe("requested");
  expect(await statusOf(t, out)).toBe("approved");
  expect(await outbox(t)).toEqual(told);
});

test("only the borrower cancels", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const root = await admin(t);
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-12");

  // The owner, a stranger and an admin cannot call someone else's request off.
  for (const who of [ada, cleo, root]) {
    await expectFail(ACTIONS.cancel(who, loanId), "FORBIDDEN");
  }
  expect(await statusOf(t, loanId)).toBe("requested");

  expect(await ACTIONS.cancel(bob, loanId)).toBeNull();
  const row = await loanRow(t, loanId);
  expect(row).toMatchObject({ status: "cancelled" });
  expectJustNow(row?.cancelledAt);
  // The owner decided nothing, so no decision time is written.
  expect(row).not.toHaveProperty("decidedAt");
  // The lender hears about it.
  expect((await outbox(t)).map((e) => [e.type, e.recipientId])).toEqual([
    ["requested", ada.userId],
    ["cancelled", ada.userId],
  ]);
  // Once it is off, it stays off.
  await expectFail(ACTIONS.cancel(bob, loanId), "CONFLICT");
});

// ---- cancelling and calling off an approved booking -------------------------------------

// An approved loan is a booking until its first day. Until then either side can end it; from the
// first day the tool is out, and only the owner closes it, by marking it returned.

test("the borrower can cancel an approved booking before its first day, and the lender is told", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-13");
  await ACTIONS.approve(ada, loanId);
  const approvedAt = (await loanRow(t, loanId))?.decidedAt;
  const availability = async () =>
    (await cleo.as.query(api.tools.get, { toolId }))?.availability;
  expect(await availability()).toEqual({ kind: "booked", from: "2026-12-11" });

  expect(await ACTIONS.cancel(bob, loanId)).toBeNull();

  const row = await loanRow(t, loanId);
  // The time of the approval stays as it was: it was approved, and then called off.
  expect(row).toMatchObject({ status: "cancelled", decidedAt: approvedAt });
  expectJustNow(row?.cancelledAt);
  expect(row).not.toHaveProperty("returnedAt");
  // The lender hears it as the cancellation it is.
  expect((await outbox(t)).map((e) => [e.type, e.recipientId])).toEqual([
    ["requested", ada.userId],
    ["approved", bob.userId],
    ["cancelled", ada.userId],
  ]);
  // The days are free: someone else can ask for them and be given them.
  expect(await availability()).toEqual({ kind: "available" });
  const next = await ask(cleo, toolId, "2026-12-11", "2026-12-13");
  await ACTIONS.approve(ada, next);
  // And once it is off, it stays off.
  await expectFail(ACTIONS.cancel(bob, loanId), "CONFLICT");
});

test("the owner can call off an approved booking before its first day, and the borrower is told", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-13");
  await ACTIONS.approve(ada, loanId);
  const approvedAt = (await loanRow(t, loanId))?.decidedAt;

  expect(await ACTIONS.callOff(ada, loanId)).toBeNull();

  const row = await loanRow(t, loanId);
  expect(row).toMatchObject({ status: "cancelled", decidedAt: approvedAt });
  expectJustNow(row?.cancelledAt);
  expect(row).not.toHaveProperty("returnedAt");
  // The borrower hears about it, in words of its own: this is not the borrower's cancellation.
  expect((await outbox(t)).map((e) => [e.type, e.recipientId])).toEqual([
    ["requested", ada.userId],
    ["approved", bob.userId],
    ["called_off", bob.userId],
  ]);
  // The days are free again.
  expect(
    (await cleo.as.query(api.tools.get, { toolId }))?.availability,
  ).toEqual({ kind: "available" });
  const next = await ask(cleo, toolId, "2026-12-11", "2026-12-13");
  await ACTIONS.approve(ada, next);
  // Once it is off it stays off, whichever way anyone tries to end it.
  await expectFail(ACTIONS.callOff(ada, loanId), "CONFLICT");
  await expectFail(ACTIONS.cancel(bob, loanId), "CONFLICT");
  await expectFail(ACTIONS.markReturned(ada, loanId), "CONFLICT");
});

test("once the tool is out, the borrower cannot cancel and the owner cannot call it off", async () => {
  const { t, ada, bob, toolId } = await board();
  // Approved, and its first day is today.
  const loanId = await insertLoan(t, {
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
    status: "approved",
    startDate: TODAY,
    endDate: "2026-12-12",
    decidedAt: Date.now(),
  });
  const before = await loanRow(t, loanId);

  const forBorrower = await expectFail(ACTIONS.cancel(bob, loanId), "CONFLICT");
  const forOwner = await expectFail(ACTIONS.callOff(ada, loanId), "CONFLICT");

  // Each is told why, and what is left to do.
  expect(forBorrower).toMatch(/already started/);
  expect(forOwner).toMatch(/already started/);
  expect(forOwner).toMatch(/mark it returned/i);
  expect(await loanRow(t, loanId)).toEqual(before);
  expect(await outbox(t)).toEqual([]);

  // Marking it returned is how it ends.
  await ACTIONS.markReturned(ada, loanId);
  expect(await statusOf(t, loanId)).toBe("returned");
});

test("markReturned waits for the loan to start, and points to calling it off", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-13");
  await ACTIONS.approve(ada, loanId);
  const before = await loanRow(t, loanId);
  const told = await outbox(t);

  const message = await expectFail(ACTIONS.markReturned(ada, loanId), "CONFLICT");

  expect(message).toBe("This loan hasn't started yet. Call it off instead.");
  // Nothing was written, and the borrower was not sent a receipt.
  expect(await loanRow(t, loanId)).toEqual(before);
  expect(await outbox(t)).toEqual(told);

  // From midnight at the start of the first day the tool counts as out.
  vi.setSystemTime(new Date("2026-12-11T00:00:00Z"));
  await ACTIONS.markReturned(ada, loanId);
  expect(await statusOf(t, loanId)).toBe("returned");
});

// Each action only works from the status it is meant for. Cancel and call off also have to wait
// for the right moment, which the tests above cover; an approved loan that has not started is the
// one status Cancel takes besides requested.
const WRONG_STATUS = (
  [
    ["cancel", "borrower", ["declined", "cancelled", "returned"]],
    ["approve", "owner", ["approved", "declined", "cancelled", "returned"]],
    ["decline", "owner", ["approved", "declined", "cancelled", "returned"]],
    ["callOff", "owner", ["requested", "declined", "cancelled", "returned"]],
    ["markReturned", "owner", ["requested", "declined", "cancelled", "returned"]],
  ] as const
).flatMap(([action, actor, statuses]) =>
  statuses.map((status) => ({ action, actor, status })),
);

test.each(WRONG_STATUS)(
  "$action is refused with CONFLICT on a loan that is $status, and changes nothing",
  async ({ action, actor, status }) => {
    const { t, ada, bob, toolId } = await board();
    const loanId = await insertLoan(t, {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
      startDate: "2026-12-11",
      endDate: "2026-12-12",
      status,
      ...(status === "returned" ? { returnedAt: Date.now() } : {}),
    });
    const before = await loanRow(t, loanId);

    await expectFail(
      ACTIONS[action](actor === "owner" ? ada : bob, loanId),
      "CONFLICT",
    );

    expect(await loanRow(t, loanId)).toEqual(before);
    expect(await outbox(t)).toEqual([]);
  },
);

test("a loan that does not exist is NOT_FOUND for every action", async () => {
  const { t, ada, bob, toolId } = await board();
  const gone = await insertLoan(t, {
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
  });
  await t.run((ctx) => ctx.db.delete(gone));

  for (const action of Object.values(ACTIONS)) {
    await expectFail(action(bob, gone), "NOT_FOUND");
    await expectFail(action(ada, gone), "NOT_FOUND");
  }
  expect(await outbox(t)).toEqual([]);
});

// ---- myRequests, incoming, get ----------------------------------------------------------

test("myRequests and incoming show only the caller's loans, with first names only", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const fork = await bob.as.mutation(api.tools.create, {
    ...DRILL,
    name: "Garden fork",
    category: "garden",
  });
  const bobDrill = await ask(bob, toolId, "2026-12-11", "2026-12-12");
  const cleoDrill = await ask(cleo, toolId, "2026-12-14", "2026-12-15");
  const adaFork = await ask(ada, fork, "2026-12-11", "2026-12-12");

  const bobsRequests = await bob.as.query(api.loans.myRequests, {});
  const adasRequests = await ada.as.query(api.loans.myRequests, {});
  const adasIncoming = await ada.as.query(api.loans.incoming, {});

  // Each person sees their own side, and nothing of anyone else's.
  expect(ids(bobsRequests)).toEqual([bobDrill]);
  expect(ids(adasRequests)).toEqual([adaFork]);
  expect(ids(await cleo.as.query(api.loans.myRequests, {}))).toEqual([
    cleoDrill,
  ]);
  expect(ids(adasIncoming)).toEqual([cleoDrill, bobDrill]);
  expect(ids(await bob.as.query(api.loans.incoming, {}))).toEqual([adaFork]);
  expect(await cleo.as.query(api.loans.incoming, {})).toEqual([]);

  // What a loan looks like to the person who asked.
  expect(bobsRequests).toEqual([
    {
      _id: bobDrill,
      toolId,
      toolName: "Cordless drill",
      toolRemoved: false,
      startDate: "2026-12-11",
      endDate: "2026-12-12",
      status: "requested",
      overdue: false,
      started: false,
      ownerFirstName: "Ada",
      borrowerFirstName: "Bob",
      isOwner: false,
      isBorrower: true,
      createdAt: expect.any(Number),
    },
  ]);
  expect(bobsRequests[0].createdAt).toBe(
    (await loanRow(t, bobDrill))?._creationTime,
  );
  // And to the person it was asked of.
  expect(adasIncoming[1]).toMatchObject({
    _id: bobDrill,
    ownerFirstName: "Ada",
    borrowerFirstName: "Bob",
    isOwner: true,
    isBorrower: false,
  });

  // Every view has exactly the agreed fields, and no one's email or surname is among them.
  for (const view of [...bobsRequests, ...adasRequests, ...adasIncoming]) {
    expect(Object.keys(view).sort()).toEqual([...LOAN_VIEW_KEYS].sort());
  }
  const text = JSON.stringify([bobsRequests, adasRequests, adasIncoming]);
  for (const hidden of ["@", "example.com", "Lovelace", "Stone", "Park"]) {
    expect(text).not.toContain(hidden);
  }
});

test("incoming lists waiting requests first, then the rest, each newest first", async () => {
  const { ada, bob, cleo, toolId } = await board();
  const a = await ask(bob, toolId, "2026-12-11", "2026-12-12");
  await ACTIONS.approve(ada, a);
  const b = await ask(cleo, toolId, "2026-12-14", "2026-12-15");
  await ACTIONS.decline(ada, b);
  const c = await ask(bob, toolId, "2026-12-17", "2026-12-18");
  const d = await ask(cleo, toolId, "2026-12-20", "2026-12-21");
  const e = await ask(bob, toolId, "2026-12-25", "2026-12-26");
  await ACTIONS.cancel(bob, e);

  // The two still waiting are on top, since that is where the owner has something to do. Plain
  // newest first would put the cancelled one at the very top.
  expect(ids(await ada.as.query(api.loans.incoming, {}))).toEqual([
    d,
    c,
    e,
    b,
    a,
  ]);
  // The borrower's own list is newest first, whatever the status.
  expect(ids(await bob.as.query(api.loans.myRequests, {}))).toEqual([e, c, a]);
  expect(ids(await cleo.as.query(api.loans.myRequests, {}))).toEqual([d, b]);
});

test("loans on a removed tool still list with toolRemoved true", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const root = await admin(t);
  const waiting = await ask(bob, toolId, "2026-12-11", "2026-12-12");
  const out = await ask(cleo, toolId, "2026-12-14", "2026-12-15");
  await ACTIONS.approve(ada, out);

  // An admin takes the listing down: requests still waiting are called off, and a loan that was
  // approved stays as it is.
  await t.run(async (ctx) => {
    await cancelPendingRequests(ctx, toolId);
    await ctx.db.patch(toolId, {
      removedAt: Date.now(),
      removedBy: root.userId,
      removedReason: "Listed by mistake",
    });
  });

  // The listing itself is gone for everyone but an admin...
  expect(await bob.as.query(api.tools.get, { toolId })).toBeNull();
  // ...but the loans on it are still in both people's lists, and can still be opened.
  expect(await bob.as.query(api.loans.myRequests, {})).toMatchObject([
    {
      _id: waiting,
      status: "cancelled",
      toolName: "Cordless drill",
      toolRemoved: true,
    },
  ]);
  expect(await cleo.as.query(api.loans.myRequests, {})).toMatchObject([
    { _id: out, status: "approved", toolRemoved: true },
  ]);
  expect(await ada.as.query(api.loans.incoming, {})).toMatchObject([
    { _id: out, toolRemoved: true },
    { _id: waiting, toolRemoved: true },
  ]);
  expect(await bob.as.query(api.loans.get, { loanId: waiting })).toMatchObject({
    toolRemoved: true,
  });

  // The loan that was out can still be marked returned once it has started, although the listing
  // is gone.
  vi.setSystemTime(new Date("2026-12-14T09:00:00Z"));
  await ACTIONS.markReturned(ada, out);
  expect(await statusOf(t, out)).toBe("returned");
});

test("get returns null to a stranger and the loan to an admin", async () => {
  const { t, ada, bob, cleo, toolId } = await board();
  const root = await admin(t);
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-12");

  expect(await cleo.as.query(api.loans.get, { loanId })).toBeNull();

  // An admin sees the loan, and sees it as someone who is neither side of it.
  const forAdmin = await root.as.query(api.loans.get, { loanId });
  expect(forAdmin).toMatchObject({
    _id: loanId,
    toolName: "Cordless drill",
    ownerFirstName: "Ada",
    borrowerFirstName: "Bob",
    isOwner: false,
    isBorrower: false,
  });
  expect(Object.keys(forAdmin ?? {}).sort()).toEqual(
    [...LOAN_VIEW_KEYS].sort(),
  );
  expect(JSON.stringify(forAdmin)).not.toContain("@");
  // The two people on it see where they stand.
  expect(await ada.as.query(api.loans.get, { loanId })).toMatchObject({
    isOwner: true,
    isBorrower: false,
  });
  expect(await bob.as.query(api.loans.get, { loanId })).toMatchObject({
    isOwner: false,
    isBorrower: true,
  });

  // A loan that is not there is null for everyone, not an error.
  await t.run((ctx) => ctx.db.delete(loanId));
  expect(await bob.as.query(api.loans.get, { loanId })).toBeNull();
  expect(await root.as.query(api.loans.get, { loanId })).toBeNull();
});

test("a loan is overdue only when it is approved, not back, and past its last day", async () => {
  const { t, ada, bob, toolId } = await board();
  const loan = (fields: LoanFields) =>
    insertLoan(t, {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
      ...fields,
    });
  const over = { startDate: "2026-12-01", endDate: "2026-12-05" };
  const cases = {
    "out, ended yesterday": await loan({
      status: "approved",
      startDate: "2026-12-05",
      endDate: "2026-12-09",
    }),
    "out, ends today": await loan({
      status: "approved",
      startDate: "2026-12-08",
      endDate: TODAY,
    }),
    "out, ends later": await loan({
      status: "approved",
      startDate: "2026-12-08",
      endDate: "2026-12-12",
    }),
    "approved but carrying a return time": await loan({
      status: "approved",
      returnedAt: Date.now(),
      ...over,
    }),
    returned: await loan({ status: "returned", returnedAt: Date.now(), ...over }),
    "asked, dates over": await loan({ status: "requested", ...over }),
    "declined, dates over": await loan({ status: "declined", ...over }),
    "cancelled, dates over": await loan({ status: "cancelled", ...over }),
  };

  const views = await bob.as.query(api.loans.myRequests, {});
  const overdue = new Map(views.map((view) => [view._id, view.overdue]));

  expect(
    Object.fromEntries(
      Object.entries(cases).map(([name, id]) => [name, overdue.get(id)]),
    ),
  ).toEqual({
    "out, ended yesterday": true,
    "out, ends today": false,
    "out, ends later": false,
    "approved but carrying a return time": false,
    returned: false,
    "asked, dates over": false,
    "declined, dates over": false,
    "cancelled, dates over": false,
  });
});

test("an approved loan turns overdue the day after its last day, and stops once it is returned", async () => {
  const { ada, bob, toolId } = await board();
  const loanId = await ask(bob, toolId, "2026-12-11", "2026-12-12");
  await ACTIONS.approve(ada, loanId);
  const overdue = async () =>
    (await bob.as.query(api.loans.get, { loanId }))?.overdue;

  vi.setSystemTime(new Date("2026-12-12T23:59:00Z"));
  expect(await overdue()).toBe(false);
  vi.setSystemTime(new Date("2026-12-13T00:01:00Z"));
  expect(await overdue()).toBe(true);

  await ACTIONS.markReturned(ada, loanId);
  expect(await overdue()).toBe(false);
});

test("a loan has started from its first day, and not before", async () => {
  const { t, ada, bob, toolId } = await board();
  const loan = (fields: LoanFields) =>
    insertLoan(t, {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
      ...fields,
    });
  const cases = {
    "begins tomorrow": await loan({
      status: "approved",
      startDate: "2026-12-11",
      endDate: "2026-12-12",
    }),
    "begins today": await loan({
      status: "approved",
      startDate: TODAY,
      endDate: "2026-12-12",
    }),
    "began yesterday": await loan({
      status: "approved",
      startDate: "2026-12-09",
      endDate: "2026-12-12",
    }),
    "asked for, begins tomorrow": await loan({
      status: "requested",
      startDate: "2026-12-11",
      endDate: "2026-12-12",
    }),
  };

  const views = await bob.as.query(api.loans.myRequests, {});
  const started = new Map(views.map((view) => [view._id, view.started]));

  expect(
    Object.fromEntries(
      Object.entries(cases).map(([name, id]) => [name, started.get(id)]),
    ),
  ).toEqual({
    "begins tomorrow": false,
    "begins today": true,
    "began yesterday": true,
    "asked for, begins tomorrow": false,
  });
});

// "Today" is the UTC day. At these two moments the date where the server runs can differ from it:
// late in the UTC day for places ahead of UTC (in Pakistan it is already 02:30 the next morning),
// and early in the UTC day for places behind it (in Los Angeles it is still the evening before).
// A day worked out in local time would be wrong in one of them.
const DAY_EDGES = [
  { clock: "2026-12-10T21:30:00Z", where: "late in the UTC day" },
  { clock: "2026-12-10T02:30:00Z", where: "early in the UTC day" },
];

test.each(DAY_EDGES)(
  "request, approve and overdue all use the UTC day, $where",
  async ({ clock }) => {
    // Set before anything is written: the test database never lets its clock run backwards.
    vi.setSystemTime(new Date(clock));
    const { t, ada, bob, toolId } = await board();
    const fork = await insertTool(t, ada.userId, { name: "Garden fork" });
    const loan = (tool: Id<"tools">, fields: LoanFields) =>
      insertLoan(t, {
        toolId: tool,
        ownerId: ada.userId,
        borrowerId: bob.userId,
        ...fields,
      });

    // Asking: yesterday is over, today is not.
    await expectFail(
      ask(bob, toolId, "2026-12-09", "2026-12-09"),
      "INVALID_INPUT",
    );
    await ask(bob, toolId, TODAY, TODAY);

    // Approving: a request that ended yesterday has passed, one that ends today has not.
    const endedYesterday = await loan(toolId, {
      startDate: "2026-12-08",
      endDate: "2026-12-09",
    });
    const endsToday = await loan(toolId, {
      startDate: "2026-12-08",
      endDate: TODAY,
    });
    await expectFail(ACTIONS.approve(ada, endedYesterday), "CONFLICT");
    await ACTIONS.approve(ada, endsToday);

    // Overdue: a loan that ended yesterday and is still out is, one that ends today is not.
    const lateYesterday = await loan(fork, {
      status: "approved",
      startDate: "2026-12-05",
      endDate: "2026-12-09",
    });
    const lateToday = await loan(fork, {
      status: "approved",
      startDate: "2026-12-05",
      endDate: TODAY,
    });
    const views = await bob.as.query(api.loans.myRequests, {});
    const overdue = new Map(views.map((view) => [view._id, view.overdue]));
    expect(overdue.get(lateYesterday)).toBe(true);
    expect(overdue.get(lateToday)).toBe(false);
  },
);

test.each(DAY_EDGES)(
  "whether a loan has started, and so what can be done with it, follows the UTC day, $where",
  async ({ clock }) => {
    vi.setSystemTime(new Date(clock));
    const { t, ada, bob, toolId } = await board();
    const fork = await insertTool(t, ada.userId, { name: "Garden fork" });
    const approved = (tool: Id<"tools">, startDate: string, endDate: string) =>
      insertLoan(t, {
        toolId: tool,
        ownerId: ada.userId,
        borrowerId: bob.userId,
        status: "approved",
        startDate,
        endDate,
      });
    const startsToday = await approved(toolId, TODAY, "2026-12-12");
    const startsTomorrow = await approved(fork, "2026-12-11", "2026-12-12");

    const views = await bob.as.query(api.loans.myRequests, {});
    const started = new Map(views.map((view) => [view._id, view.started]));
    expect(started.get(startsToday)).toBe(true);
    expect(started.get(startsTomorrow)).toBe(false);

    // Out from today: nobody can call it off, and the owner can mark it returned.
    await expectFail(ACTIONS.cancel(bob, startsToday), "CONFLICT");
    await expectFail(ACTIONS.callOff(ada, startsToday), "CONFLICT");
    await ACTIONS.markReturned(ada, startsToday);
    // Not out until tomorrow: the other way round.
    await expectFail(ACTIONS.markReturned(ada, startsTomorrow), "CONFLICT");
    await ACTIONS.callOff(ada, startsTomorrow);

    expect(await statusOf(t, startsToday)).toBe("returned");
    expect(await statusOf(t, startsTomorrow)).toBe("cancelled");
  },
);

test("a loan still shows when the people or the listing on it are gone", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const cleo = await signUp(t, CLEO);
  const drill = await insertTool(t, ada.userId);
  const gone = await insertTool(t, ada.userId, { name: "Gone tool" });
  await insertLoan(t, {
    toolId: drill,
    ownerId: ada.userId,
    borrowerId: bob.userId,
  });
  await insertLoan(t, {
    toolId: gone,
    ownerId: ada.userId,
    borrowerId: cleo.userId,
  });
  // Bob's account row is removed, and so is the second listing's row.
  await t.run(async (ctx) => {
    await ctx.db.delete(bob.userId);
    await ctx.db.delete(gone);
  });

  // The page shows a neutral name instead of breaking.
  expect(
    (await ada.as.query(api.loans.incoming, {})).map((view) => [
      view.toolName,
      view.toolRemoved,
      view.borrowerFirstName,
    ]),
  ).toEqual([
    ["Removed listing", true, "Cleo"],
    ["Cordless drill", false, "Neighbour"],
  ]);

  // The same for a lender whose row is gone.
  await t.run((ctx) => ctx.db.delete(ada.userId));
  expect(
    (await cleo.as.query(api.loans.myRequests, {})).map(
      (view) => view.ownerFirstName,
    ),
  ).toEqual(["Neighbour"]);
});

// ---- signed out -------------------------------------------------------------------------

const SIGNED_OUT: Record<
  string,
  (t: Tester, target: { toolId: Id<"tools">; loanId: Id<"loans"> }) => Promise<unknown>
> = {
  request: (t, { toolId }) =>
    t.mutation(api.loans.request, {
      toolId,
      startDate: "2026-12-11",
      endDate: "2026-12-12",
    }),
  cancel: (t, { loanId }) => t.mutation(api.loans.cancel, { loanId }),
  approve: (t, { loanId }) => t.mutation(api.loans.approve, { loanId }),
  decline: (t, { loanId }) => t.mutation(api.loans.decline, { loanId }),
  callOff: (t, { loanId }) => t.mutation(api.loans.callOff, { loanId }),
  markReturned: (t, { loanId }) =>
    t.mutation(api.loans.markReturned, { loanId }),
  myRequests: (t) => t.query(api.loans.myRequests, {}),
  incoming: (t) => t.query(api.loans.incoming, {}),
  get: (t, { loanId }) => t.query(api.loans.get, { loanId }),
};

test.each(Object.keys(SIGNED_OUT))(
  "signed-out calls to %s are refused",
  async (name) => {
    const t = initTest();
    const ada = await signUp(t, ADA);
    const bob = await signUp(t, BOB);
    const toolId = await insertTool(t, ada.userId);
    const loanId = await insertLoan(t, {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
    });

    await expectFail(SIGNED_OUT[name](t, { toolId, loanId }), "NOT_AUTHENTICATED");
  },
);
