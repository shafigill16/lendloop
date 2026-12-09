import type { WithoutSystemFields } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { writeAudit } from "./lib/audit";
import type { LoanStatus } from "./lib/constants";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, signUp, type Tester } from "./test.helpers";

// Every test runs at noon UTC on 10 December 2026. The clock is frozen so "today" in the dates
// below stays put.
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
const ROOT = {
  subject: "user_root",
  name: "Root Admin",
  givenName: "Root",
  email: "root@example.com",
};

// What the listing form sends.
const DRILL = {
  name: "Cordless drill",
  category: "power-tools",
  condition: "good",
  description: "18V with two batteries.",
} as const;

type LoanFields = Partial<WithoutSystemFields<Doc<"loans">>>;

// Ada, Bob and Cleo are members. Root is an admin, and is on none of the loans unless a test puts
// them there.
async function board() {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const cleo = await signUp(t, CLEO);
  const root = await signUp(t, ROOT);
  await makeAdmin(t, root.userId);
  return { t, ada, bob, cleo, root };
}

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

const toolRow = (t: Tester, toolId: Id<"tools">) =>
  t.run((ctx) => ctx.db.get(toolId));
const loanStatus = async (t: Tester, loanId: Id<"loans">) =>
  (await t.run((ctx) => ctx.db.get(loanId)))?.status;
const auditRows = (t: Tester) =>
  t.run((ctx) => ctx.db.query("auditLog").collect());
const outbox = (t: Tester) => t.run((ctx) => ctx.db.query("outbox").collect());
const names = (rows: Array<{ name: string }>) => rows.map((row) => row.name);
const ids = (views: Array<{ _id: Id<"loans"> }>) =>
  views.map((view) => view._id);

// A mutation's own clock can sit a millisecond past the frozen one, so a time it writes is checked
// to the second.
function expectJustNow(ms: number | undefined) {
  expect(ms).toBeGreaterThanOrEqual(Date.parse(NOW));
  expect(ms).toBeLessThan(Date.parse(NOW) + 1000);
}

// Puts the name of the function in the failure, for the tests that loop over all of them.
async function named<T>(name: string, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw new Error(
      `${name}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

// Every field an admin gets about a loan. It is the same view a member gets, so nothing else may
// be added without a decision: the ids of the people, their emails and their surnames stay out.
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

// ---- who may call what ------------------------------------------------------------------

type Target = { toolId: Id<"tools">; userId: Id<"users"> };

// Each admin function, called with arguments that would work for an admin, so a refusal can only
// be about who is asking.
const ADMIN_CALLS: Record<
  string,
  (as: Tester, target: Target) => Promise<unknown>
> = {
  removeListing: (as, { toolId }) =>
    as.mutation(api.admin.removeListing, { toolId, reason: "Not a tool" }),
  loans: (as) => as.query(api.admin.loans, {}),
  tools: (as) => as.query(api.admin.tools, {}),
  users: (as) => as.query(api.admin.users, {}),
  setTrusted: (as, { userId }) =>
    as.mutation(api.admin.setTrusted, { userId, trusted: true }),
  auditLog: (as) => as.query(api.admin.auditLog, {}),
};

test("plain users get FORBIDDEN on every admin function", async () => {
  const { t, ada, bob, root } = await board();
  const toolId = await insertTool(t, ada.userId);
  const loanId = await insertLoan(t, {
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
  });
  const target = { toolId, userId: ada.userId };

  // Ada owns the listing and Bob is on the loan, and neither is an admin: being involved gives no
  // right to the admin functions.
  for (const person of [ada, bob]) {
    for (const [name, call] of Object.entries(ADMIN_CALLS)) {
      await named(name, expectFail(call(person.as, target), "FORBIDDEN"));
    }
  }

  // Nothing happened: the listing is up, the request is waiting, nobody is trusted, nobody was
  // told, and nothing is logged.
  expect(await toolRow(t, toolId)).not.toHaveProperty("removedAt");
  expect(await loanStatus(t, loanId)).toBe("requested");
  expect((await t.run((ctx) => ctx.db.get(ada.userId)))?.trustedLender).toBe(
    false,
  );
  expect(await outbox(t)).toEqual([]);
  expect(await auditRows(t)).toEqual([]);

  // The same calls go through for an admin, so the refusals above were about the caller.
  for (const [name, call] of Object.entries(ADMIN_CALLS)) {
    await named(name, call(root.as, target));
  }
});

test("the table of admin calls covers every function admin.ts exports", async () => {
  const exported = Object.keys(await import("./admin")).sort();
  expect(Object.keys(ADMIN_CALLS).sort()).toEqual(exported);
});

test.each(Object.keys(ADMIN_CALLS))(
  "signed-out calls to %s are refused",
  async (name) => {
    const { t, ada } = await board();
    const toolId = await insertTool(t, ada.userId);

    await expectFail(
      ADMIN_CALLS[name](t, { toolId, userId: ada.userId }),
      "NOT_AUTHENTICATED",
    );
  },
);

// ---- removeListing ----------------------------------------------------------------------

test("removeListing hides the tool, cancels pending requests, keeps approved loans, audits with reason", async () => {
  const { t, ada, bob, cleo, root } = await board();
  const toolId = await insertTool(t, ada.userId);
  const otherTool = await insertTool(t, ada.userId, {
    name: "Garden fork",
    category: "garden",
  });
  const loanOn = (
    tool: Id<"tools">,
    borrowerId: Id<"users">,
    fields: LoanFields = {},
  ) =>
    insertLoan(t, { toolId: tool, ownerId: ada.userId, borrowerId, ...fields });

  const fromBob = await loanOn(toolId, bob.userId);
  const fromCleo = await loanOn(toolId, cleo.userId, {
    startDate: "2026-12-14",
    endDate: "2026-12-15",
  });
  // Out today. Its owner could not take the listing down while this is out, but an admin can.
  const out = await loanOn(toolId, cleo.userId, {
    status: "approved",
    startDate: "2026-12-08",
    endDate: "2026-12-12",
  });
  // Already settled, so neither is touched or announced.
  const declined = await loanOn(toolId, bob.userId, { status: "declined" });
  const returned = await loanOn(toolId, cleo.userId, {
    status: "returned",
    returnedAt: Date.now() - 60_000,
  });
  // A request on a different tool of Ada's has nothing to do with this one.
  const elsewhere = await loanOn(otherTool, bob.userId);

  expect(
    await root.as.mutation(api.admin.removeListing, {
      toolId,
      reason: "  Not a tool, a pet snake \n",
    }),
  ).toBeNull();

  // The listing is kept, marked with who took it down, when, and why (trimmed).
  const removed = await toolRow(t, toolId);
  expect(removed?.removedBy).toBe(root.userId);
  expectJustNow(removed?.removedAt);
  expect(removed?.removedReason).toBe("Not a tool, a pet snake");

  // It is gone from every list, and from its owner, but an admin can still open it.
  expect(names(await bob.as.query(api.tools.list, {}))).toEqual(["Garden fork"]);
  expect(names(await ada.as.query(api.tools.mine, {}))).toEqual([
    "Garden fork",
  ]);
  expect(names(await t.query(api.tools.listPublic, {}))).toEqual([
    "Garden fork",
  ]);
  expect(await bob.as.query(api.tools.get, { toolId })).toBeNull();
  expect(await ada.as.query(api.tools.get, { toolId })).toBeNull();
  expect(await root.as.query(api.tools.get, { toolId })).toMatchObject({
    name: "Cordless drill",
  });

  // The requests that were waiting are called off. Nothing else is touched, the loan that is out
  // included.
  expect(await loanStatus(t, fromBob)).toBe("cancelled");
  expect(await loanStatus(t, fromCleo)).toBe("cancelled");
  expect(await loanStatus(t, out)).toBe("approved");
  expect(await loanStatus(t, declined)).toBe("declined");
  expect(await loanStatus(t, returned)).toBe("returned");
  expect(await loanStatus(t, elsewhere)).toBe("requested");

  // One listing_removed per cancelled request, each for the person who asked and none for anything
  // else, and one listing_taken_down for the owner, who is told about the listing and not about a
  // loan.
  const events = await outbox(t);
  expect(events).toHaveLength(3);
  const closed = events.filter((event) => event.type === "listing_removed");
  expect(closed).toHaveLength(2);
  for (const event of closed) {
    expect(event).toMatchObject({ toolId, status: "pending", attempts: 0 });
  }
  expect(
    Object.fromEntries(closed.map((event) => [event.loanId, event.recipientId])),
  ).toEqual({ [fromBob]: bob.userId, [fromCleo]: cleo.userId });
  const takenDown = events.filter(
    (event) => event.type === "listing_taken_down",
  );
  expect(takenDown).toHaveLength(1);
  expect(takenDown[0]).toMatchObject({
    toolId,
    recipientId: ada.userId,
    status: "pending",
    attempts: 0,
  });
  expect(takenDown[0]).not.toHaveProperty("loanId");

  // One audit row, with the admin as the actor and the reason as given (trimmed).
  const audit = await auditRows(t);
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    actorId: root.userId,
    action: "tool.removed",
    targetType: "tool",
    targetId: toolId,
    reason: "Not a tool, a pet snake",
  });

  // The lender can still take the tool back in, although the listing is gone.
  await ada.as.mutation(api.loans.markReturned, { loanId: out });
  expect(await loanStatus(t, out)).toBe("returned");
});

test("removeListing tells the owner even when no request was waiting", async () => {
  const { t, ada, root } = await board();
  const toolId = await insertTool(t, ada.userId);

  await root.as.mutation(api.admin.removeListing, {
    toolId,
    reason: "Not a tool",
  });

  // Nobody asked for the tool, so there is no listing_removed row, and the owner's notice is the
  // only event.
  expect(await outbox(t)).toMatchObject([
    {
      type: "listing_taken_down",
      toolId,
      recipientId: ada.userId,
      status: "pending",
      attempts: 0,
    },
  ]);
});

test("removeListing refuses a reason shorter than 3 characters", async () => {
  const { t, ada, bob, root } = await board();
  const toolId = await insertTool(t, ada.userId);
  const waiting = await insertLoan(t, {
    toolId,
    ownerId: ada.userId,
    borrowerId: bob.userId,
  });

  // Calls that skip the dialog send whatever they like, and spaces do not count.
  for (const reason of ["", " ", "ab", "  ab  ", "\n a \t"]) {
    const message = await expectFail(
      root.as.mutation(api.admin.removeListing, { toolId, reason }),
      "INVALID_INPUT",
    );
    expect(message).toMatch(/3 to 200 characters/);
  }

  // Nothing happened: the listing is up, the request is waiting, nobody was told, and nothing is
  // logged.
  expect(await toolRow(t, toolId)).not.toHaveProperty("removedAt");
  expect(await loanStatus(t, waiting)).toBe("requested");
  expect(await outbox(t)).toEqual([]);
  expect(await auditRows(t)).toEqual([]);
});

test("removeListing refuses a reason of 201 characters, even with spaces around it", async () => {
  const { t, ada, root } = await board();
  const toolId = await insertTool(t, ada.userId);

  for (const reason of ["r".repeat(201), ` ${"r".repeat(201)} `]) {
    await expectFail(
      root.as.mutation(api.admin.removeListing, { toolId, reason }),
      "INVALID_INPUT",
    );
  }

  expect(await toolRow(t, toolId)).not.toHaveProperty("removedAt");
  expect(await auditRows(t)).toEqual([]);
});

test.each([
  { what: "exactly 3 characters", reason: "abc", stored: "abc" },
  { what: "3 characters once trimmed", reason: "  abc\n", stored: "abc" },
  {
    what: "exactly 200 characters",
    reason: "r".repeat(200),
    stored: "r".repeat(200),
  },
  {
    what: "200 characters with spaces around it",
    reason: ` ${"r".repeat(200)} `,
    stored: "r".repeat(200),
  },
])(
  "removeListing accepts a reason of $what and keeps it trimmed",
  async ({ reason, stored }) => {
    const { t, ada, root } = await board();
    const toolId = await insertTool(t, ada.userId);

    await root.as.mutation(api.admin.removeListing, { toolId, reason });

    expect((await toolRow(t, toolId))?.removedReason).toBe(stored);
    expect((await auditRows(t))[0].reason).toBe(stored);
  },
);

test("removeListing refuses a listing that is missing or already removed, and keeps the first record", async () => {
  const { t, ada, root } = await board();
  const toolId = await insertTool(t, ada.userId);
  const missing = await insertTool(t, ada.userId);
  await t.run((ctx) => ctx.db.delete(missing));

  await expectFail(
    root.as.mutation(api.admin.removeListing, {
      toolId: missing,
      reason: "Not a tool",
    }),
    "NOT_FOUND",
  );
  expect(await auditRows(t)).toEqual([]);
  expect(await outbox(t)).toEqual([]);

  await root.as.mutation(api.admin.removeListing, {
    toolId,
    reason: "Not a tool",
  });
  const first = await toolRow(t, toolId);
  const told = await outbox(t);
  expect(told).toMatchObject([{ type: "listing_taken_down" }]);

  // A second admin gets to it a moment later: refused, and the first removal's who, when and why
  // are left as they were, with no second row in the log and no second notice to the owner.
  const second = await signUp(t, { subject: "user_second", name: "Second Admin" });
  await makeAdmin(t, second.userId);
  const message = await expectFail(
    second.as.mutation(api.admin.removeListing, {
      toolId,
      reason: "A different reason",
    }),
    "CONFLICT",
  );
  expect(message).toMatch(/already been removed/);
  expect(await toolRow(t, toolId)).toEqual(first);
  expect(await auditRows(t)).toHaveLength(1);
  expect(await outbox(t)).toEqual(told);
});

// ---- setTrusted -------------------------------------------------------------------------

test("setTrusted shows the badge in tools.list and writes one audit row", async () => {
  const { t, ada, bob, root } = await board();
  const toolId = await insertTool(t, ada.userId);
  const badge = async () =>
    (await bob.as.query(api.tools.list, {}))[0].ownerTrusted;
  expect(await badge()).toBe(false);

  expect(
    await root.as.mutation(api.admin.setTrusted, {
      userId: ada.userId,
      trusted: true,
    }),
  ).toBeNull();

  // Everyone who looks at Ada's listing now sees the badge.
  expect(await badge()).toBe(true);
  expect((await bob.as.query(api.tools.get, { toolId }))?.ownerTrusted).toBe(
    true,
  );
  const audit = await auditRows(t);
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    actorId: root.userId,
    action: "user.trusted",
    targetType: "user",
    targetId: ada.userId,
  });
  expect(audit[0]).not.toHaveProperty("reason");

  // Saying it again changes nothing and logs nothing.
  await root.as.mutation(api.admin.setTrusted, {
    userId: ada.userId,
    trusted: true,
  });
  expect(await auditRows(t)).toHaveLength(1);
});

test("setTrusted takes the badge away, and logs only a change that happened", async () => {
  const { t, ada, bob, root } = await board();
  await insertTool(t, ada.userId);
  const badge = async () =>
    (await bob.as.query(api.tools.list, {}))[0].ownerTrusted;
  const setTrusted = (trusted: boolean) =>
    root.as.mutation(api.admin.setTrusted, { userId: ada.userId, trusted });

  // Ada was never trusted, so there is nothing to take away.
  expect(await setTrusted(false)).toBeNull();
  expect(await auditRows(t)).toEqual([]);

  await setTrusted(true);
  expect(await setTrusted(false)).toBeNull();
  expect(await badge()).toBe(false);
  expect((await auditRows(t)).map((row) => row.action)).toEqual([
    "user.trusted",
    "user.untrusted",
  ]);

  // Again, with nothing to change.
  await setTrusted(false);
  expect(await auditRows(t)).toHaveLength(2);
});

test("setTrusted refuses a member who does not exist", async () => {
  const { t, cleo, root } = await board();
  await t.run((ctx) => ctx.db.delete(cleo.userId));

  await expectFail(
    root.as.mutation(api.admin.setTrusted, {
      userId: cleo.userId,
      trusted: true,
    }),
    "NOT_FOUND",
  );
  expect(await auditRows(t)).toEqual([]);
});

// ---- loans ------------------------------------------------------------------------------

test("admin loans lists every user's loans and filters by status", async () => {
  const { t, ada, bob, cleo, root } = await board();
  const drill = await insertTool(t, ada.userId);
  const fork = await insertTool(t, bob.userId, {
    name: "Garden fork",
    category: "garden",
  });
  const ladder = await insertTool(t, cleo.userId, {
    name: "Old ladder",
    removedAt: Date.now(),
    removedBy: root.userId,
  });

  // Inserted oldest first, so the list below has to run the other way. Five of them are between
  // the members; the sixth is Root's own request, the one loan the admin is on.
  const bobAsksAda = await insertLoan(t, {
    toolId: drill,
    ownerId: ada.userId,
    borrowerId: bob.userId,
  });
  const cleoHasDrill = await insertLoan(t, {
    toolId: drill,
    ownerId: ada.userId,
    borrowerId: cleo.userId,
    status: "approved",
    startDate: "2026-12-14",
    endDate: "2026-12-15",
  });
  const adaTurnedDown = await insertLoan(t, {
    toolId: fork,
    ownerId: bob.userId,
    borrowerId: ada.userId,
    status: "declined",
  });
  const cleoReturnedFork = await insertLoan(t, {
    toolId: fork,
    ownerId: bob.userId,
    borrowerId: cleo.userId,
    status: "returned",
    returnedAt: Date.now(),
  });
  const onRemoved = await insertLoan(t, {
    toolId: ladder,
    ownerId: cleo.userId,
    borrowerId: bob.userId,
    status: "cancelled",
  });
  const rootAsks = await insertLoan(t, {
    toolId: drill,
    ownerId: ada.userId,
    borrowerId: root.userId,
    startDate: "2026-12-20",
    endDate: "2026-12-21",
  });

  const everything = await root.as.query(api.admin.loans, {});

  // Everyone's loans, newest first.
  expect(ids(everything)).toEqual([
    rootAsks,
    onRemoved,
    cleoReturnedFork,
    adaTurnedDown,
    cleoHasDrill,
    bobAsksAda,
  ]);

  // The admin is the viewer: only the loan Root is on says so, and as the borrower.
  expect(
    everything.filter((view) => view.isOwner || view.isBorrower),
  ).toMatchObject([{ _id: rootAsks, isOwner: false, isBorrower: true }]);
  expect(everything[0]).toMatchObject({
    toolName: "Cordless drill",
    ownerFirstName: "Ada",
    borrowerFirstName: "Root",
    status: "requested",
  });
  // A loan on a listing that has been taken down still shows, marked as such.
  expect(everything[1]).toMatchObject({
    _id: onRemoved,
    toolName: "Old ladder",
    toolRemoved: true,
  });

  // One status at a time, each newest first.
  const withStatus = async (status: LoanStatus) =>
    ids(await root.as.query(api.admin.loans, { status }));
  expect(await withStatus("requested")).toEqual([rootAsks, bobAsksAda]);
  expect(await withStatus("approved")).toEqual([cleoHasDrill]);
  expect(await withStatus("declined")).toEqual([adaTurnedDown]);
  expect(await withStatus("cancelled")).toEqual([onRemoved]);
  expect(await withStatus("returned")).toEqual([cleoReturnedFork]);

  // Every view has exactly the agreed fields, and no one's email or surname is among them.
  for (const view of everything) {
    expect(Object.keys(view).sort()).toEqual([...LOAN_VIEW_KEYS].sort());
  }
  const text = JSON.stringify(everything);
  for (const hidden of ["@", "example.com", "Lovelace", "Stone", "Park"]) {
    expect(text).not.toContain(hidden);
  }
});

test("admin loans is empty when there are none, and for a status nobody has", async () => {
  const { t, ada, bob, root } = await board();
  expect(await root.as.query(api.admin.loans, {})).toEqual([]);

  const toolId = await insertTool(t, ada.userId);
  await insertLoan(t, { toolId, ownerId: ada.userId, borrowerId: bob.userId });

  expect(await root.as.query(api.admin.loans, { status: "returned" })).toEqual(
    [],
  );
});

// ---- tools ------------------------------------------------------------------------------

test("admin tools lists listings with the owner's full name, and removed ones only when asked", async () => {
  const { t, ada, bob, root } = await board();
  const drill = await insertTool(t, ada.userId);
  const fork = await insertTool(t, bob.userId, {
    name: "Garden fork",
    category: "garden",
    condition: "worn",
    description: "Old but sturdy.",
  });
  const hedge = await insertTool(t, ada.userId, { name: "Hedge trimmer" });
  await root.as.mutation(api.admin.removeListing, {
    toolId: hedge,
    reason: "Not a tool",
  });
  await insertTool(t, root.userId, { name: "Step ladder" });
  await t.run((ctx) => ctx.db.patch(ada.userId, { trustedLender: true }));

  // Newest first, and the removed one is left out unless it is asked for.
  const listed = await root.as.query(api.admin.tools, {});
  expect(names(listed)).toEqual(["Step ladder", "Garden fork", "Cordless drill"]);
  expect(
    names(await root.as.query(api.admin.tools, { includeRemoved: false })),
  ).toEqual(names(listed));

  // What a member sees of a listing, plus the owner's whole name, and no removal fields while it
  // is up.
  expect(listed[2]).toEqual({
    _id: drill,
    name: "Cordless drill",
    category: "power-tools",
    condition: "good",
    description: "18V with two batteries.",
    ownerFirstName: "Ada",
    ownerTrusted: true,
    availability: { kind: "available" },
    isMine: false,
    ownerName: "Ada Lovelace",
  });
  expect(listed[2]).not.toHaveProperty("removedAt");
  expect(listed[2]).not.toHaveProperty("removedReason");
  expect(listed[1]).toMatchObject({
    _id: fork,
    ownerName: "Bob Stone",
    ownerTrusted: false,
  });
  // The admin is the viewer, so their own listing says so.
  expect(listed[0]).toMatchObject({ isMine: true, ownerName: "Root Admin" });

  // Asked for, the removed listing is there, with when and why it came down.
  const everything = await root.as.query(api.admin.tools, {
    includeRemoved: true,
  });
  expect(names(everything)).toEqual([
    "Step ladder",
    "Hedge trimmer",
    "Garden fork",
    "Cordless drill",
  ]);
  expect(everything[1]).toMatchObject({
    _id: hedge,
    ownerName: "Ada Lovelace",
    removedReason: "Not a tool",
  });
  expectJustNow(everything[1].removedAt);
});

test("admin tools shows a listing whose owner's row is gone, under a neutral name", async () => {
  const { t, bob, root } = await board();
  await insertTool(t, bob.userId);
  await t.run((ctx) => ctx.db.delete(bob.userId));

  expect(await root.as.query(api.admin.tools, {})).toMatchObject([
    { ownerName: "Neighbour", ownerFirstName: "Neighbour" },
  ]);
});

// ---- users ------------------------------------------------------------------------------

test("admin users lists every member with their listing count, and no email", async () => {
  const { t, ada, bob, cleo, root } = await board();
  await insertTool(t, ada.userId, { name: "Drill" });
  await insertTool(t, ada.userId, { name: "Fork" });
  // A listing that has been taken down is not one of the member's listings any more.
  await insertTool(t, ada.userId, {
    name: "Gone",
    removedAt: Date.now(),
    removedBy: root.userId,
  });
  await insertTool(t, bob.userId, { name: "Stove", category: "camping" });
  await t.run((ctx) => ctx.db.patch(bob.userId, { trustedLender: true }));

  const rows = await root.as.query(api.admin.users, {});

  // Newest sign-up first, with exactly the agreed fields.
  expect(rows).toEqual([
    {
      _id: root.userId,
      name: "Root Admin",
      firstName: "Root",
      role: "admin",
      trustedLender: false,
      listingCount: 0,
    },
    {
      _id: cleo.userId,
      name: "Cleo Park",
      firstName: "Cleo",
      role: "user",
      trustedLender: false,
      listingCount: 0,
    },
    {
      _id: bob.userId,
      name: "Bob Stone",
      firstName: "Bob",
      role: "user",
      trustedLender: true,
      listingCount: 1,
    },
    {
      _id: ada.userId,
      name: "Ada Lovelace",
      firstName: "Ada",
      role: "user",
      trustedLender: false,
      listingCount: 2,
    },
  ]);
  const text = JSON.stringify(rows);
  expect(text).not.toContain("@");
  expect(text).not.toContain("example.com");
});

test("admin users follows a change of role and of trust", async () => {
  const { t, ada, root } = await board();
  const roleAndBadge = async () =>
    (await root.as.query(api.admin.users, {}))
      .filter((row) => row._id === ada.userId)
      .map((row) => [row.role, row.trustedLender]);
  expect(await roleAndBadge()).toEqual([["user", false]]);

  await root.as.mutation(api.admin.setTrusted, {
    userId: ada.userId,
    trusted: true,
  });
  await t.mutation(internal.operator.grantAdmin, { email: ADA.email });

  expect(await roleAndBadge()).toEqual([["admin", true]]);
});

// ---- auditLog ---------------------------------------------------------------------------

test("auditLog shows Operator for grantAdmin entries", async () => {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);

  // The operator makes Ada an admin from the command line: no signed-in user is behind it. Then
  // Ada does something of her own.
  await t.mutation(internal.operator.grantAdmin, { email: ADA.email });
  await ada.as.mutation(api.admin.setTrusted, {
    userId: bob.userId,
    trusted: true,
  });

  const log = await ada.as.query(api.admin.auditLog, {});

  // Newest first, with exactly the agreed fields.
  expect(log).toEqual([
    {
      _id: expect.any(String),
      at: expect.any(Number),
      actorName: "Ada Lovelace",
      action: "user.trusted",
      targetType: "user",
      targetId: bob.userId,
      targetLabel: "Bob Stone",
    },
    {
      _id: expect.any(String),
      at: expect.any(Number),
      actorName: "Operator",
      action: "user.admin_granted",
      targetType: "user",
      targetId: ada.userId,
      targetLabel: "Ada Lovelace",
    },
  ]);
  // The time is when the row was written.
  const rows = await auditRows(t);
  expect(log.map((entry) => entry._id)).toEqual(
    rows.map((row) => row._id).reverse(),
  );
  expect(log.map((entry) => entry.at)).toEqual(
    rows.map((row) => row._creationTime).reverse(),
  );
});

test("auditLog shows who acted and why, and copes with an actor who is gone", async () => {
  const { t, ada, bob, root } = await board();
  await makeAdmin(t, ada.userId);
  const toolId = await insertTool(t, bob.userId);
  await ada.as.mutation(api.admin.removeListing, {
    toolId,
    reason: "Not a tool",
  });
  await root.as.mutation(api.admin.setTrusted, {
    userId: bob.userId,
    trusted: true,
  });

  const log = await root.as.query(api.admin.auditLog, {});
  expect(log).toMatchObject([
    { actorName: "Root Admin", action: "user.trusted" },
    {
      actorName: "Ada Lovelace",
      action: "tool.removed",
      targetType: "tool",
      targetId: toolId,
      reason: "Not a tool",
    },
  ]);
  // A reason is there only when one was given.
  expect(log[0]).not.toHaveProperty("reason");

  // Ada's account row is removed later. Her entries stay in the log, under a name that says so.
  await t.run((ctx) => ctx.db.delete(ada.userId));
  expect(
    (await root.as.query(api.admin.auditLog, {})).map(
      (entry) => entry.actorName,
    ),
  ).toEqual(["Root Admin", "Unknown user"]);
});

test("auditLog names each target, and says (deleted) once it is gone", async () => {
  const { t, ada, bob, root } = await board();
  const toolId = await insertTool(t, bob.userId, { name: "Hedge trimmer" });
  await root.as.mutation(api.admin.removeListing, {
    toolId,
    reason: "Not a tool",
  });
  await root.as.mutation(api.admin.setTrusted, {
    userId: ada.userId,
    trusted: true,
  });
  const entries = () => root.as.query(api.admin.auditLog, {});

  // A removal reads as the listing's name, which it still has because a removed listing is kept,
  // and a trust change as the member's whole name. The id stays alongside.
  expect(await entries()).toMatchObject([
    {
      action: "user.trusted",
      targetType: "user",
      targetId: ada.userId,
      targetLabel: "Ada Lovelace",
    },
    {
      action: "tool.removed",
      targetType: "tool",
      targetId: toolId,
      targetLabel: "Hedge trimmer",
    },
  ]);

  // Both rows are deleted later, which nothing in the app does. The entries stay, and say so.
  await t.run(async (ctx) => {
    await ctx.db.delete(toolId);
    await ctx.db.delete(ada.userId);
  });
  expect(await entries()).toMatchObject([
    { targetId: ada.userId, targetLabel: "(deleted)" },
    { targetId: toolId, targetLabel: "(deleted)" },
  ]);
});

test("auditLog names a loan by the tool on it, and says (deleted) when the loan or its tool is gone", async () => {
  const { t, ada, bob, root } = await board();
  const fork = await insertTool(t, ada.userId, {
    name: "Garden fork",
    category: "garden",
  });
  const ladder = await insertTool(t, ada.userId, { name: "Step ladder" });
  const loanOn = (toolId: Id<"tools">, fields: LoanFields = {}) =>
    insertLoan(t, {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
      ...fields,
    });
  const onFork = await loanOn(fork);
  const onLadder = await loanOn(ladder);
  const cancelled = await loanOn(fork, { status: "cancelled" });

  // No admin action targets a loan yet, so these rows go straight into the log. Only the target
  // matters here.
  for (const loanId of [onFork, onLadder, cancelled]) {
    await t.run((ctx) =>
      ctx.db.insert("auditLog", {
        action: "loan.changed",
        targetType: "loan",
        targetId: loanId,
      }),
    );
  }
  const labels = async () =>
    (await root.as.query(api.admin.auditLog, {})).map(
      (entry) => entry.targetLabel,
    );

  // A loan is named after its tool, whatever state the loan is in. Newest entry first.
  expect(await labels()).toEqual(["Garden fork", "Step ladder", "Garden fork"]);

  // The ladder's row is deleted outright, and so is the third loan's: neither can be named.
  await t.run(async (ctx) => {
    await ctx.db.delete(ladder);
    await ctx.db.delete(cancelled);
  });
  expect(await labels()).toEqual(["(deleted)", "(deleted)", "Garden fork"]);

  // A tool that was taken down rather than deleted still has its name.
  await t.run((ctx) =>
    ctx.db.patch(fork, { removedAt: Date.now(), removedBy: root.userId }),
  );
  expect(await labels()).toEqual(["(deleted)", "(deleted)", "Garden fork"]);
});

test("auditLog does not name a target through another table's id, or through text that is not an id", async () => {
  const { t, ada, root } = await board();
  const toolId = await insertTool(t, ada.userId, { name: "Cordless drill" });
  const file = (
    targetType: "tool" | "user" | "loan",
    targetId: string,
  ) =>
    t.run((ctx) =>
      ctx.db.insert("auditLog", { action: "tool.removed", targetType, targetId }),
    );
  // Each of these points at a row that exists, but not at one of the kind it is filed under.
  await file("tool", ada.userId);
  await file("user", toolId);
  await file("loan", toolId);
  // And this is not an id at all. Reading the log must not fail over it.
  await file("tool", "not-an-id");

  const log = await root.as.query(api.admin.auditLog, {});

  expect(log.map((entry) => entry.targetLabel)).toEqual([
    "(deleted)",
    "(deleted)",
    "(deleted)",
    "(deleted)",
  ]);
  // The ids are shown as they were written.
  expect(log.map((entry) => entry.targetId)).toEqual([
    "not-an-id",
    toolId,
    toolId,
    ada.userId,
  ]);
});

test("auditLog shows an automation entry under a name, since there is no row to look up", async () => {
  const { t, root } = await board();
  await t.run((ctx) =>
    writeAudit(ctx, {
      actorId: root.userId,
      action: "automation.paused",
      targetType: "automation",
      targetId: "notifications",
    }),
  );

  expect(await root.as.query(api.admin.auditLog, {})).toMatchObject([
    {
      actorName: "Root Admin",
      action: "automation.paused",
      targetType: "automation",
      targetId: "notifications",
      targetLabel: "Email automation",
    },
  ]);
});

test("auditLog returns the newest 100 entries, newest first", async () => {
  const { t, root } = await board();
  await t.run(async (ctx) => {
    for (let i = 1; i <= 105; i++) {
      await writeAudit(ctx, {
        action: "user.trusted",
        targetType: "user",
        targetId: `member-${i}`,
      });
    }
  });

  const log = await root.as.query(api.admin.auditLog, {});

  expect(log).toHaveLength(100);
  expect(log[0].targetId).toBe("member-105");
  expect(log[99].targetId).toBe("member-6");
  const times = log.map((entry) => entry.at);
  expect(times).toEqual([...times].sort((a, b) => b - a));
});

test("auditLog is empty before anything has been done", async () => {
  const { root } = await board();

  expect(await root.as.query(api.admin.auditLog, {})).toEqual([]);
});

// ---- privacy ----------------------------------------------------------------------------

test("nothing an admin reads carries an email or a sign-in identifier", async () => {
  const { t, ada, bob, cleo, root } = await board();
  const drill = await insertTool(t, ada.userId);
  const hedge = await insertTool(t, bob.userId, { name: "Hedge trimmer" });
  await insertLoan(t, {
    toolId: drill,
    ownerId: ada.userId,
    borrowerId: bob.userId,
  });
  await root.as.mutation(api.admin.removeListing, {
    toolId: hedge,
    reason: "Not a tool",
  });
  await root.as.mutation(api.admin.setTrusted, {
    userId: cleo.userId,
    trusted: true,
  });
  await t.mutation(internal.operator.grantAdmin, { email: CLEO.email });

  const seen = JSON.stringify([
    await root.as.query(api.admin.loans, {}),
    await root.as.query(api.admin.tools, { includeRemoved: true }),
    await root.as.query(api.admin.users, {}),
    await root.as.query(api.admin.auditLog, {}),
  ]);

  // The sign-in identifiers are what the app keeps to recognise a person, so the text is checked
  // against the real ones. Four people have signed up, so none of the checks is empty.
  const members = await t.run((ctx) => ctx.db.query("users").collect());
  expect(members).toHaveLength(4);
  const hidden = [
    "@",
    "example.com",
    "tokenIdentifier",
    ...members.map((member) => member.tokenIdentifier),
    ...[ADA, BOB, CLEO, ROOT].map((person) => person.subject),
  ];
  for (const text of hidden) {
    expect(seen).not.toContain(text);
  }
});
