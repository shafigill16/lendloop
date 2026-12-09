import type { WithoutSystemFields } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, signUp, type Tester } from "./test.helpers";
import { cancelPendingRequests } from "./tools";

// Every test runs at noon UTC on 10 December 2026. The clock is frozen so "today" and "later" in
// the dates below stay put, and so the rate limiter's hourly window cannot roll over mid-test.
const NOW = "2026-12-10T12:00:00Z";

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

// What the listing form sends.
const DRILL = {
  name: "Cordless drill",
  category: "power-tools",
  condition: "good",
  description: "18V with two batteries.",
} as const;

type ListingFields = {
  name: string;
  category: string;
  condition: string;
  description: string;
};
type LoanFields = Partial<WithoutSystemFields<Doc<"loans">>>;

// Listings and loans are put straight into their tables, so each test starts from exactly the
// rows it describes, and does not depend on how a loan comes to exist.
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

const names = (rows: Array<{ name: string }>) => rows.map((row) => row.name);

// ---- listPublic -------------------------------------------------------------------------

test("listPublic returns only name, category and id", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  await insertTool(t, ada.userId, { name: "Cordless drill" });
  await insertTool(t, ada.userId, {
    name: "Garden fork",
    category: "garden",
    condition: "worn",
    description: "Old but sturdy.",
  });

  // Called with no sign-in at all.
  const rows = await t.query(api.tools.listPublic, {});

  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(Object.keys(row).sort()).toEqual(["_id", "category", "name"]);
  }
  expect(rows[1]).toMatchObject({ name: "Garden fork", category: "garden" });
});

test("listPublic hides removed tools and tools on loan today", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const lend = (toolId: Id<"tools">, fields: LoanFields) =>
    insertLoan(t, {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
      ...fields,
    });

  await insertTool(t, ada.userId, { name: "Open drill" });

  const chainsaw = await insertTool(t, ada.userId, { name: "Chainsaw" });
  await lend(chainsaw, {
    status: "approved",
    startDate: "2026-12-09",
    endDate: "2026-12-11",
  });

  // Past its end date and never marked returned: still out.
  const ladder = await insertTool(t, ada.userId, { name: "Ladder" });
  await lend(ladder, {
    status: "approved",
    startDate: "2026-12-01",
    endDate: "2026-12-05",
  });

  await insertTool(t, ada.userId, {
    name: "Hedge trimmer",
    removedAt: Date.now(),
    removedBy: ada.userId,
  });

  // Back on the shelf after a loan, and only asked about: both can be borrowed.
  const washer = await insertTool(t, ada.userId, { name: "Pressure washer" });
  await lend(washer, {
    status: "returned",
    startDate: "2026-12-01",
    endDate: "2026-12-05",
    returnedAt: Date.now(),
  });
  const cutter = await insertTool(t, ada.userId, { name: "Tile cutter" });
  await lend(cutter, { status: "requested" });

  expect(names(await t.query(api.tools.listPublic, {}))).toEqual([
    "Open drill",
    "Pressure washer",
    "Tile cutter",
  ]);
});

test("listPublic lists a tool that is booked for later, but not one that is out today", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const approve = (toolId: Id<"tools">, startDate: string, endDate: string) =>
    insertLoan(t, {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
      status: "approved",
      startDate,
      endDate,
    });

  await insertTool(t, ada.userId, { name: "Open drill" });

  // Booked but not out yet, so it can still be borrowed before then and on other dates. One
  // starts tomorrow, the tightest case, and one is further off.
  const wheelbarrow = await insertTool(t, ada.userId, { name: "Wheelbarrow" });
  await approve(wheelbarrow, "2026-12-11", "2026-12-12");
  const trestle = await insertTool(t, ada.userId, { name: "Trestle" });
  await approve(trestle, "2026-12-20", "2026-12-22");

  // A loan that starts today has begun: out, not booked.
  const jack = await insertTool(t, ada.userId, { name: "Pallet jack" });
  await approve(jack, "2026-12-10", "2026-12-10");

  // Out today with another booking behind it: still out, so still off the list.
  const chainsaw = await insertTool(t, ada.userId, { name: "Chainsaw" });
  await approve(chainsaw, "2026-12-09", "2026-12-11");
  await approve(chainsaw, "2026-12-20", "2026-12-22");

  expect(names(await t.query(api.tools.listPublic, {}))).toEqual([
    "Open drill",
    "Trestle",
    "Wheelbarrow",
  ]);
});

test("listPublic sorts by name, ignoring capital letters", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  for (const name of ["ladder", "Drill", "axe"]) {
    await insertTool(t, ada.userId, { name });
  }

  expect(names(await t.query(api.tools.listPublic, {}))).toEqual([
    "axe",
    "Drill",
    "ladder",
  ]);
});

// ---- create -----------------------------------------------------------------------------

test("create trims, validates, and owner sees it in mine", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);

  const toolId = await ada.as.mutation(api.tools.create, {
    name: "  Cordless drill \n",
    category: "power-tools",
    condition: "good",
    description: "\t18V, two batteries  ",
  });

  const row = await t.run((ctx) => ctx.db.get(toolId));
  expect(row).toMatchObject({
    ownerId: ada.userId,
    name: "Cordless drill",
    category: "power-tools",
    condition: "good",
    description: "18V, two batteries",
  });
  expect(row).not.toHaveProperty("removedAt");

  expect(await ada.as.query(api.tools.mine, {})).toEqual([
    {
      _id: toolId,
      name: "Cordless drill",
      category: "power-tools",
      condition: "good",
      description: "18V, two batteries",
      ownerFirstName: "Ada",
      ownerTrusted: false,
      availability: { kind: "available" },
      isMine: true,
      pendingCount: 0,
    },
  ]);
});

test("create refuses whitespace-only name, 281-char description, unknown category", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const create = (change: Partial<ListingFields>) =>
    ada.as.mutation(api.tools.create, { ...DRILL, ...change });

  // Calls like these skip the form, so the server has to refuse them itself.
  await expectFail(create({ name: "   \n\t " }), "INVALID_INPUT");
  await expectFail(create({ description: "x".repeat(281) }), "INVALID_INPUT");
  await expectFail(create({ category: "weapons" }), "INVALID_INPUT");

  expect(await ada.as.query(api.tools.mine, {})).toEqual([]);
});

const REFUSED: Array<{ what: string; change: Partial<ListingFields> }> = [
  { what: "an empty name", change: { name: "" } },
  { what: "a name of one character", change: { name: " A " } },
  { what: "a name of 61 characters", change: { name: "n".repeat(61) } },
  // Characters that cannot be seen, or that break a name across lines. Trimming only takes them
  // off the ends, so these are inside the name or at its start.
  { what: "a name with a NUL in it", change: { name: "Dr\u0000ill" } },
  { what: "a name with a line break in it", change: { name: "Drill\nPro" } },
  { what: "a name with a tab in it", change: { name: "Drill\tPro" } },
  { what: "a name with DEL in it", change: { name: "Dri\u007Fll" } },
  { what: "a name that starts with a bell", change: { name: "\u0007Drill" } },
  {
    what: "a name with a terminal escape sequence in it",
    change: { name: "\u001B[31mDrill" },
  },
  {
    what: "a description of 281 characters once trimmed",
    change: { description: ` ${"d".repeat(281)} ` },
  },
  { what: "an empty category", change: { category: "" } },
  {
    what: "a category label instead of its value",
    change: { category: "Power tools" },
  },
  { what: "an unknown condition", change: { condition: "mint" } },
  { what: "an empty condition", change: { condition: "" } },
];

test.each(REFUSED)("create refuses $what", async ({ change }) => {
  const t = initTest();
  const ada = await signUp(t, ADA);

  await expectFail(
    ada.as.mutation(api.tools.create, { ...DRILL, ...change }),
    "INVALID_INPUT",
  );
  expect(await ada.as.query(api.tools.mine, {})).toEqual([]);
});

const ACCEPTED: Array<{ what: string; change: Partial<ListingFields> }> = [
  { what: "a name of 2 characters", change: { name: "Ax" } },
  { what: "a name of 60 characters", change: { name: "n".repeat(60) } },
  // Only control characters are refused: letters from other languages, symbols and emoji are not.
  {
    what: "a name with accents, a dash and an emoji",
    change: { name: "Perceuse à percussion – 18V \u{1F527}" },
  },
  {
    what: "a name with punctuation in it",
    change: { name: `Chef's knife (8", carbon-steel) #2` },
  },
  {
    what: "a description of 280 characters",
    change: { description: "d".repeat(280) },
  },
  {
    what: "a 280-character description with spaces around it",
    change: { description: `  ${"d".repeat(280)}  ` },
  },
  { what: "no description", change: { description: "" } },
];

test.each(ACCEPTED)("create accepts $what", async ({ change }) => {
  const t = initTest();
  const ada = await signUp(t, ADA);

  await ada.as.mutation(api.tools.create, { ...DRILL, ...change });

  expect(await ada.as.query(api.tools.mine, {})).toHaveLength(1);
});

test("a name with a control character is refused in plain words, on create and on update", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const toolId = await insertTool(t, ada.userId);
  const name = "Drill\u0000Pro";

  const onCreate = await expectFail(
    ada.as.mutation(api.tools.create, { ...DRILL, name }),
    "INVALID_INPUT",
  );
  const onUpdate = await expectFail(
    ada.as.mutation(api.tools.update, { toolId, ...DRILL, name }),
    "INVALID_INPUT",
  );

  // The form shows this message as it is, so it says what is wrong, and not in code points.
  for (const message of [onCreate, onUpdate]) {
    expect(message).toBe(
      "The name can't contain line breaks or other control characters.",
    );
  }
});

test("create is rate limited at 10 per hour", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);

  for (let i = 1; i <= 10; i++) {
    await ada.as.mutation(api.tools.create, { ...DRILL, name: `Drill ${i}` });
  }
  const message = await expectFail(
    ada.as.mutation(api.tools.create, { ...DRILL, name: "Drill 11" }),
    "RATE_LIMITED",
  );
  expect(message).toMatch(/Try again in \d+ minutes?\./);
  expect(await ada.as.query(api.tools.mine, {})).toHaveLength(10);

  // The allowance is per person.
  await bob.as.mutation(api.tools.create, DRILL);
});

test("a refused listing does not use up the hourly allowance", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);

  for (let i = 1; i <= 9; i++) {
    await ada.as.mutation(api.tools.create, { ...DRILL, name: `Drill ${i}` });
  }
  for (let i = 0; i < 5; i++) {
    await expectFail(
      ada.as.mutation(api.tools.create, { ...DRILL, name: " " }),
      "INVALID_INPUT",
    );
  }

  // Ten real listings fit, and the eleventh does not.
  await ada.as.mutation(api.tools.create, { ...DRILL, name: "Drill 10" });
  await expectFail(
    ada.as.mutation(api.tools.create, { ...DRILL, name: "Drill 11" }),
    "RATE_LIMITED",
  );
});

// ---- update -----------------------------------------------------------------------------

test("only the owner can update", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const root = await signUp(t, { subject: "user_root", name: "Root Admin" });
  await makeAdmin(t, root.userId);
  const toolId = await ada.as.mutation(api.tools.create, DRILL);
  const change = {
    toolId,
    name: "  Hammer drill ",
    category: "hand-tools",
    condition: "fair",
    description: " Heavy. ",
  };

  // Bob is refused, and so is an admin who is not the owner. Nothing changes.
  await expectFail(bob.as.mutation(api.tools.update, change), "FORBIDDEN");
  await expectFail(root.as.mutation(api.tools.update, change), "FORBIDDEN");
  expect(await t.run((ctx) => ctx.db.get(toolId))).toMatchObject({
    name: "Cordless drill",
    category: "power-tools",
  });

  // Ada can, and the text is trimmed as on create.
  expect(await ada.as.mutation(api.tools.update, change)).toBeNull();
  expect(await t.run((ctx) => ctx.db.get(toolId))).toMatchObject({
    ownerId: ada.userId,
    name: "Hammer drill",
    category: "hand-tools",
    condition: "fair",
    description: "Heavy.",
  });
});

test.each(REFUSED)(
  "update refuses $what and leaves the listing as it was",
  async ({ change }) => {
    const t = initTest();
    const ada = await signUp(t, ADA);
    const toolId = await insertTool(t, ada.userId);

    await expectFail(
      ada.as.mutation(api.tools.update, { toolId, ...DRILL, ...change }),
      "INVALID_INPUT",
    );
    expect(await t.run((ctx) => ctx.db.get(toolId))).toMatchObject(DRILL);
  },
);

test("a removed or missing listing cannot be updated or removed", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const removed = await insertTool(t, ada.userId, {
    removedAt: Date.now(),
    removedBy: ada.userId,
  });
  const missing = await insertTool(t, ada.userId);
  await t.run((ctx) => ctx.db.delete(missing));

  for (const toolId of [removed, missing]) {
    await expectFail(
      ada.as.mutation(api.tools.update, { toolId, ...DRILL }),
      "NOT_FOUND",
    );
    await expectFail(ada.as.mutation(api.tools.remove, { toolId }), "NOT_FOUND");
    // The same answer for someone else: a removed listing is simply not there.
    await expectFail(bob.as.mutation(api.tools.remove, { toolId }), "NOT_FOUND");
  }
});

// ---- remove -----------------------------------------------------------------------------

test("remove is refused while an approved loan is out", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const toolId = await insertTool(t, ada.userId);
  const out = await insertLoan(t, {
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
    status: "approved",
    startDate: "2026-12-09",
    endDate: "2026-12-11",
  });
  const waiting = await insertLoan(t, {
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
    startDate: "2026-12-20",
    endDate: "2026-12-21",
  });

  const message = await expectFail(
    ada.as.mutation(api.tools.remove, { toolId }),
    "CONFLICT",
  );
  // The owner is told what ends each kind of loan: a booking is called off, a loan that is out is
  // marked returned.
  expect(message).toMatch(/hasn't started/);
  expect(message).toMatch(/called off/);
  expect(message).toMatch(/marked returned/);

  // Nothing happened: the listing is still there, the waiting request is still waiting, and
  // nobody was told anything.
  expect(await t.run((ctx) => ctx.db.get(toolId))).not.toHaveProperty(
    "removedAt",
  );
  expect((await t.run((ctx) => ctx.db.get(waiting)))?.status).toBe("requested");
  expect(await t.run((ctx) => ctx.db.query("outbox").collect())).toEqual([]);

  // With the tool back, the listing can go.
  await ada.as.mutation(api.loans.markReturned, { loanId: out });
  expect(await ada.as.mutation(api.tools.remove, { toolId })).toBeNull();
});

test("remove is refused for an approved loan that has not started yet, until it is called off", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const toolId = await insertTool(t, ada.userId);
  const booking = await insertLoan(t, {
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
    status: "approved",
    startDate: "2026-12-20",
    endDate: "2026-12-22",
  });

  await expectFail(ada.as.mutation(api.tools.remove, { toolId }), "CONFLICT");

  // The way out is the one the message gives: call the booking off, then take the listing down.
  await ada.as.mutation(api.loans.callOff, { loanId: booking });
  expect(await ada.as.mutation(api.tools.remove, { toolId })).toBeNull();
});

test("only the owner can remove", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const root = await signUp(t, { subject: "user_root", name: "Root Admin" });
  await makeAdmin(t, root.userId);
  const toolId = await insertTool(t, ada.userId);

  await expectFail(bob.as.mutation(api.tools.remove, { toolId }), "FORBIDDEN");
  await expectFail(
    root.as.mutation(api.tools.remove, { toolId }),
    "FORBIDDEN",
  );
  expect(await t.run((ctx) => ctx.db.get(toolId))).not.toHaveProperty(
    "removedAt",
  );
});

test("remove cancels pending requests and emits listing_removed to each borrower", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const cleo = await signUp(t, CLEO);
  const toolId = await insertTool(t, ada.userId);
  const otherTool = await insertTool(t, ada.userId, {
    name: "Garden fork",
    category: "garden",
  });
  const loanOn = (
    tool: Id<"tools">,
    borrowerId: Id<"users">,
    fields: LoanFields = {},
  ) => insertLoan(t, { toolId: tool, ownerId: ada.userId, borrowerId, ...fields });

  const fromBob = await loanOn(toolId, bob.userId);
  const fromCleo = await loanOn(toolId, cleo.userId, {
    startDate: "2026-12-14",
    endDate: "2026-12-15",
  });
  // Already settled, so neither is touched or announced.
  const declined = await loanOn(toolId, bob.userId, { status: "declined" });
  const returned = await loanOn(toolId, cleo.userId, {
    status: "returned",
    returnedAt: Date.now() - 60_000,
  });
  // A request on a different tool of Ada's has nothing to do with this one.
  const elsewhere = await loanOn(otherTool, bob.userId);

  expect(await ada.as.mutation(api.tools.remove, { toolId })).toBeNull();

  const statusOf = async (id: Id<"loans">) =>
    (await t.run((ctx) => ctx.db.get(id)))?.status;
  expect(await statusOf(fromBob)).toBe("cancelled");
  expect(await statusOf(fromCleo)).toBe("cancelled");
  expect(await statusOf(declined)).toBe("declined");
  expect(await statusOf(returned)).toBe("returned");
  expect(await statusOf(elsewhere)).toBe("requested");

  // One event per cancelled request, each for the person who asked and for the tool. The owner
  // took the listing down themselves, so unlike an admin's removal there is no notice to them.
  const events = await t.run((ctx) => ctx.db.query("outbox").collect());
  expect(events).toHaveLength(2);
  for (const event of events) {
    expect(event).toMatchObject({
      type: "listing_removed",
      toolId,
      status: "pending",
      attempts: 0,
    });
  }
  expect(
    Object.fromEntries(events.map((event) => [event.loanId, event.recipientId])),
  ).toEqual({ [fromBob]: bob.userId, [fromCleo]: cleo.userId });

  // The listing is kept, marked with who removed it and when. A mutation's own clock can sit a
  // millisecond past the frozen one, so "when" is checked to the second.
  const removed = await t.run((ctx) => ctx.db.get(toolId));
  expect(removed?.removedBy).toBe(ada.userId);
  expect(removed?.removedAt).toBeGreaterThanOrEqual(Date.parse(NOW));
  expect(removed?.removedAt).toBeLessThan(Date.parse(NOW) + 1000);
  expect(removed).not.toHaveProperty("removedReason");

  // And it is gone from every list.
  expect(names(await bob.as.query(api.tools.list, {}))).toEqual([
    "Garden fork",
  ]);
  expect(names(await ada.as.query(api.tools.mine, {}))).toEqual([
    "Garden fork",
  ]);
  expect(names(await t.query(api.tools.listPublic, {}))).toEqual([
    "Garden fork",
  ]);
});

test("cancelPendingRequests cancels each waiting request, announces it, and returns how many", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const cleo = await signUp(t, CLEO);
  const toolId = await insertTool(t, ada.userId);
  const otherTool = await insertTool(t, ada.userId, {
    name: "Garden fork",
    category: "garden",
  });
  const loanOn = (
    tool: Id<"tools">,
    borrowerId: Id<"users">,
    fields: LoanFields = {},
  ) => insertLoan(t, { toolId: tool, ownerId: ada.userId, borrowerId, ...fields });

  const fromBob = await loanOn(toolId, bob.userId);
  const fromCleo = await loanOn(toolId, cleo.userId, {
    startDate: "2026-12-14",
    endDate: "2026-12-15",
  });
  const declined = await loanOn(toolId, bob.userId, { status: "declined" });
  // An approved loan is not a waiting request: it stays exactly as it is.
  const approved = await loanOn(toolId, cleo.userId, {
    status: "approved",
    startDate: "2026-12-20",
    endDate: "2026-12-21",
  });
  const elsewhere = await loanOn(otherTool, bob.userId);

  expect(await t.run((ctx) => cancelPendingRequests(ctx, toolId))).toBe(2);

  const statusOf = async (id: Id<"loans">) =>
    (await t.run((ctx) => ctx.db.get(id)))?.status;
  expect(await statusOf(fromBob)).toBe("cancelled");
  expect(await statusOf(fromCleo)).toBe("cancelled");
  expect(await statusOf(declined)).toBe("declined");
  expect(await statusOf(approved)).toBe("approved");
  expect(await statusOf(elsewhere)).toBe("requested");

  const events = await t.run((ctx) => ctx.db.query("outbox").collect());
  expect(
    Object.fromEntries(events.map((event) => [event.loanId, event.recipientId])),
  ).toEqual({ [fromBob]: bob.userId, [fromCleo]: cleo.userId });
  expect(events.map((event) => event.type)).toEqual([
    "listing_removed",
    "listing_removed",
  ]);

  // Only the requests are dealt with. Taking the listing down is the caller's job.
  expect(await t.run((ctx) => ctx.db.get(toolId))).not.toHaveProperty(
    "removedAt",
  );

  // Nothing is left to cancel, so a second call does nothing and says so.
  expect(await t.run((ctx) => cancelPendingRequests(ctx, toolId))).toBe(0);
  expect(await t.run((ctx) => ctx.db.query("outbox").collect())).toHaveLength(
    2,
  );
});

// ---- get, list, mine --------------------------------------------------------------------

test("get returns null for a removed tool unless admin", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const root = await signUp(t, { subject: "user_root", name: "Root Admin" });
  await makeAdmin(t, root.userId);
  const toolId = await insertTool(t, ada.userId);

  // While it is listed, anyone signed in can open it.
  expect(await bob.as.query(api.tools.get, { toolId })).toEqual({
    _id: toolId,
    name: "Cordless drill",
    category: "power-tools",
    condition: "good",
    description: "18V with two batteries.",
    ownerFirstName: "Ada",
    ownerTrusted: false,
    availability: { kind: "available" },
    isMine: false,
  });

  await ada.as.mutation(api.tools.remove, { toolId });

  // Once removed it is gone for its owner and for everyone else. Only an admin still sees it.
  expect(await ada.as.query(api.tools.get, { toolId })).toBeNull();
  expect(await bob.as.query(api.tools.get, { toolId })).toBeNull();
  expect(await root.as.query(api.tools.get, { toolId })).toMatchObject({
    _id: toolId,
    name: "Cordless drill",
    isMine: false,
  });

  // A listing that does not exist at all gives null too, not an error.
  await t.run((ctx) => ctx.db.delete(toolId));
  expect(await bob.as.query(api.tools.get, { toolId })).toBeNull();
  expect(await root.as.query(api.tools.get, { toolId })).toBeNull();
});

test("list filters by category and shows owner first name only", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  await insertTool(t, ada.userId, { name: "Cordless drill" });
  await insertTool(t, ada.userId, { name: "Garden fork", category: "garden" });
  await insertTool(t, bob.userId, { name: "Camp stove", category: "camping" });
  await insertTool(t, ada.userId, { name: "Spade", category: "garden" });

  const garden = await bob.as.query(api.tools.list, { category: "garden" });
  expect(names(garden)).toEqual(["Spade", "Garden fork"]);
  expect(garden[0]).toMatchObject({
    ownerFirstName: "Ada",
    ownerTrusted: false,
    isMine: false,
  });

  // Everything, newest first, and each row says whether it is the caller's own.
  const everything = await bob.as.query(api.tools.list, {});
  expect(
    everything.map((tool) => [tool.name, tool.ownerFirstName, tool.isMine]),
  ).toEqual([
    ["Spade", "Ada", false],
    ["Camp stove", "Bob", true],
    ["Garden fork", "Ada", false],
    ["Cordless drill", "Ada", false],
  ]);

  // Nothing about Ada's account but her first name leaves the server.
  const text = JSON.stringify(everything);
  expect(text).not.toContain("ada@example.com");
  expect(text).not.toContain("Lovelace");
  expect(text).not.toContain("@");
});

test("list shows the Trusted Lender badge and hides removed tools", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  await insertTool(t, ada.userId, { name: "Cordless drill" });
  await insertTool(t, ada.userId, {
    name: "Hedge trimmer",
    removedAt: Date.now(),
    removedBy: ada.userId,
  });
  await t.run((ctx) => ctx.db.patch(ada.userId, { trustedLender: true }));

  const rows = await bob.as.query(api.tools.list, {});

  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: "Cordless drill", ownerTrusted: true });
});

test("availability comes from the tool's approved loans that have not been returned", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const loanOn = (toolId: Id<"tools">, fields: LoanFields) =>
    insertLoan(t, {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
      ...fields,
    });
  const tool = (name: string) => insertTool(t, ada.userId, { name });

  await tool("Idle");
  // Asked about, turned down or called off: none of that takes the tool off the shelf.
  const asked = await tool("Asked about");
  for (const status of ["requested", "declined", "cancelled"] as const) {
    await loanOn(asked, { status });
  }
  const out = await tool("Out");
  await loanOn(out, {
    status: "approved",
    startDate: "2026-12-08",
    endDate: "2026-12-12",
  });
  const overdue = await tool("Overdue");
  await loanOn(overdue, {
    status: "approved",
    startDate: "2026-12-01",
    endDate: "2026-12-05",
  });
  const booked = await tool("Booked");
  await loanOn(booked, {
    status: "approved",
    startDate: "2026-12-20",
    endDate: "2026-12-22",
  });
  const back = await tool("Back");
  await loanOn(back, {
    status: "returned",
    startDate: "2026-12-01",
    endDate: "2026-12-05",
    returnedAt: Date.now(),
  });
  // An approved loan that carries a return time counts as returned.
  const odd = await tool("Odd");
  await loanOn(odd, {
    status: "approved",
    startDate: "2026-12-08",
    endDate: "2026-12-12",
    returnedAt: Date.now(),
  });

  const rows = await bob.as.query(api.tools.list, {});

  expect(
    Object.fromEntries(rows.map((row) => [row.name, row.availability])),
  ).toEqual({
    Idle: { kind: "available" },
    "Asked about": { kind: "available" },
    Out: { kind: "on_loan", until: "2026-12-12", overdue: false },
    Overdue: { kind: "on_loan", until: "2026-12-05", overdue: true },
    Booked: { kind: "booked", from: "2026-12-20" },
    Back: { kind: "available" },
    Odd: { kind: "available" },
  });
});

test("a listing whose owner's row is gone still shows, under a neutral name", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  await insertTool(t, ada.userId);
  await t.run((ctx) => ctx.db.delete(ada.userId));

  const rows = await bob.as.query(api.tools.list, {});

  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    ownerFirstName: "Neighbour",
    ownerTrusted: false,
    isMine: false,
  });
});

test("mine lists only the caller's live listings, newest first, with their pending counts", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const cleo = await signUp(t, CLEO);
  const first = await insertTool(t, ada.userId, { name: "First" });
  const second = await insertTool(t, ada.userId, { name: "Second" });
  await insertTool(t, ada.userId, {
    name: "Gone",
    removedAt: Date.now(),
    removedBy: ada.userId,
  });
  await insertTool(t, bob.userId, { name: "Bob's own" });
  const loanOn = (
    toolId: Id<"tools">,
    borrowerId: Id<"users">,
    status: Doc<"loans">["status"],
  ) => insertLoan(t, { toolId, ownerId: ada.userId, borrowerId, status });

  // Two are waiting on "First". Approved, declined and cancelled ones are not.
  await loanOn(first, bob.userId, "requested");
  await loanOn(first, cleo.userId, "requested");
  await loanOn(first, bob.userId, "approved");
  await loanOn(first, bob.userId, "declined");
  await loanOn(second, cleo.userId, "cancelled");

  const rows = await ada.as.query(api.tools.mine, {});

  expect(
    rows.map((row) => [row.name, row.pendingCount, row.isMine]),
  ).toEqual([
    ["Second", 0, true],
    ["First", 2, true],
  ]);
});

// ---- signed out -------------------------------------------------------------------------

const SIGNED_OUT: Record<
  string,
  (t: Tester, toolId: Id<"tools">) => Promise<unknown>
> = {
  list: (t) => t.query(api.tools.list, {}),
  get: (t, toolId) => t.query(api.tools.get, { toolId }),
  mine: (t) => t.query(api.tools.mine, {}),
  create: (t) => t.mutation(api.tools.create, DRILL),
  update: (t, toolId) => t.mutation(api.tools.update, { toolId, ...DRILL }),
  remove: (t, toolId) => t.mutation(api.tools.remove, { toolId }),
};

test.each(Object.keys(SIGNED_OUT))(
  "signed-out calls to %s are refused",
  async (name) => {
    const t = initTest();
    const ada = await signUp(t, ADA);
    const toolId = await insertTool(t, ada.userId);

    await expectFail(SIGNED_OUT[name](t, toolId), "NOT_AUTHENTICATED");
  },
);
