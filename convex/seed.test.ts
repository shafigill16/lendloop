import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { CATEGORIES, LIMITS } from "./lib/constants";
import { addDays, daysBetween, daysInclusive, rangesOverlap, todayUtc } from "./lib/dates";
import { isSeedAddress } from "./lib/notify";
import { timelineEntries } from "./lib/timeline";
import { initTest } from "./test.setup";
import { signUp, type Tester } from "./test.helpers";

// The clock is frozen at noon UTC, so "today" in the checks below is the same day the seed used.
const NOW = "2026-12-10T12:00:00Z";
const TODAY = "2026-12-10";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function everything(t: Tester) {
  return await t.run(async (ctx) => ({
    users: await ctx.db.query("users").collect(),
    tools: await ctx.db.query("tools").collect(),
    loans: await ctx.db.query("loans").collect(),
    outbox: await ctx.db.query("outbox").collect(),
    events: await ctx.db.query("automationEvents").collect(),
  }));
}

async function counts(t: Tester) {
  const all = await everything(t);
  return {
    users: all.users.length,
    tools: all.tools.length,
    loans: all.loans.length,
    outbox: all.outbox.length,
  };
}

// The seeded loan of a listing, found through the listing's name.
function loanOf(all: Awaited<ReturnType<typeof everything>>, toolName: string) {
  const tool = all.tools.find((row) => row.name === toolName);
  const loan = all.loans.find((row) => row.toolId === tool?._id);
  if (tool === undefined || loan === undefined) {
    throw new Error(`no seeded loan for ${toolName}`);
  }
  return { tool, loan };
}

test("demo adds five neighbours, eight listings and five loans", async () => {
  const t = initTest();
  const result = await t.mutation(internal.seed.demo, {});

  expect(await counts(t)).toMatchObject({ users: 5, tools: 8, loans: 5 });
  expect(result).toEqual({ created: { tools: 8, loans: 5 } });
});

test("demo twice gives the same counts and no duplicates", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const first = await counts(t);
  const again = await t.mutation(internal.seed.demo, {});
  expect(await counts(t)).toEqual(first);
  // The second run created nothing new.
  expect(again).toEqual({ created: { tools: 0, loans: 0 } });

  const all = await everything(t);
  expect(new Set(all.users.map((u) => u.tokenIdentifier)).size).toBe(5);
  expect(new Set(all.tools.map((row) => row.name)).size).toBe(8);
});

test("the listings cover every category and satisfy the listing rules", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const { tools } = await everything(t);

  expect(new Set(tools.map((tool) => tool.category))).toEqual(
    new Set(CATEGORIES),
  );
  for (const tool of tools) {
    expect(tool.name.length).toBeGreaterThanOrEqual(LIMITS.toolNameMin);
    expect(tool.name.length).toBeLessThanOrEqual(LIMITS.toolNameMax);
    expect(tool.description.length).toBeLessThanOrEqual(LIMITS.descriptionMax);
    expect(tool.removedAt).toBeUndefined();
  }
});

test("no seed address is anything but @example.com, and names are first names only", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const { users } = await everything(t);

  expect(users).toHaveLength(5);
  for (const user of users) {
    expect(user.email).toMatch(/^[a-z]+@example\.com$/);
    expect(isSeedAddress(user.email)).toBe(true);
    expect(user.name).toBe(user.firstName);
    expect(user.name).not.toMatch(/\s/);
    expect(user.role).toBe("user");
  }
});

test("there is a loan in every state: one requested, one declined, one returned, two approved", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const { loans } = await everything(t);

  const byStatus = (status: Doc<"loans">["status"]) =>
    loans.filter((loan) => loan.status === status);
  expect(byStatus("requested")).toHaveLength(1);
  expect(byStatus("declined")).toHaveLength(1);
  expect(byStatus("returned")).toHaveLength(1);
  // One is out and on time, the other is overdue.
  expect(byStatus("approved")).toHaveLength(2);
  expect(byStatus("cancelled")).toHaveLength(0);
});

test("the overdue loan is 3 days past its end date today, and the other approved loan is not overdue", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const { loans } = await everything(t);

  const approved = loans.filter((loan) => loan.status === "approved");
  const overdue = approved.filter((loan) => loan.endDate < TODAY);
  const current = approved.filter((loan) => loan.endDate >= TODAY);
  expect(overdue).toHaveLength(1);
  expect(current).toHaveLength(1);

  expect(overdue[0].endDate).toBe(addDays(TODAY, -3));
  expect(daysBetween(overdue[0].endDate, TODAY)).toBe(3);
  expect(overdue[0].returnedAt).toBeUndefined();
  // The one that is out has started and has days left.
  expect(current[0].startDate <= TODAY).toBe(true);
});

test("statuses and timestamps agree with the schema, and the dates obey the app's rules", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const { loans } = await everything(t);

  for (const loan of loans) {
    expect(loan.endDate >= loan.startDate).toBe(true);
    expect(daysInclusive(loan.startDate, loan.endDate)).toBeLessThanOrEqual(
      LIMITS.loanMaxDays,
    );
    expect(loan.ownerId).not.toBe(loan.borrowerId);
    expect(loan.cancelledAt).toBeUndefined();
    if (loan.status === "requested") {
      expect(loan.decidedAt).toBeUndefined();
      expect(loan.returnedAt).toBeUndefined();
    } else {
      expect(loan.decidedAt).toBeTypeOf("number");
    }
    if (loan.status === "returned") {
      expect(loan.returnedAt).toBeTypeOf("number");
      expect(loan.returnedAt!).toBeGreaterThanOrEqual(loan.decidedAt!);
    } else {
      expect(loan.returnedAt).toBeUndefined();
    }
  }

  // A listing's loans never share a day while they are approved and not back.
  const holding = loans.filter(
    (loan) => loan.status === "approved" && loan.returnedAt === undefined,
  );
  for (const a of holding) {
    for (const b of holding) {
      if (a._id !== b._id && a.toolId === b.toolId) {
        expect(rangesOverlap(a, b)).toBe(false);
      }
    }
  }
});

test("each loan's owner is the owner of its listing", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const all = await everything(t);

  for (const loan of all.loans) {
    const tool = all.tools.find((row) => row._id === loan.toolId);
    expect(tool?.ownerId).toBe(loan.ownerId);
  }
});

test("dueReminders skips the overdue loan because its borrower is a seed user", async () => {
  vi.stubEnv("APP_URL", "http://localhost:3000");
  const t = initTest();
  await t.mutation(internal.seed.demo, {});

  const due = await t.query(internal.automation.dueReminders, {
    today: TODAY,
  });
  expect(due).toMatchObject({ paused: false, reminders: [] });

  // The same query does list an overdue loan whose borrower can be emailed, so the empty list above
  // is down to the seed borrower and nothing else.
  const overdue = (await everything(t)).loans.find(
    (loan) => loan.status === "approved" && loan.endDate < TODAY,
  )!;
  const real = await signUp(t, {
    subject: "user_real",
    name: "Real Person",
    givenName: "Real",
    email: "real@mail.test",
  });
  await t.run(async (ctx) => {
    await ctx.db.patch(overdue._id, { borrowerId: real.userId });
  });
  const control = await t.query(internal.automation.dueReminders, {
    today: TODAY,
  });
  expect(control?.reminders).toHaveLength(1);
  expect(control?.reminders[0].daysOverdue).toBe(3);
});

test("the overdue loan's timeline says the borrower was not emailed because they are a demo account", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const all = await everything(t);
  const overdue = all.loans.find(
    (loan) => loan.status === "approved" && loan.endDate < TODAY,
  )!;

  const rows = all.outbox.filter((row) => row.loanId === overdue._id);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.status).toBe("skipped");
    expect(row.skipReason).toBe("seed_user");
    expect(row.attempts).toBe(0);
  }
  const names = Object.fromEntries(all.users.map((u) => [u._id, u.firstName]));
  const lines = timelineEntries(rows, [], names);
  expect(lines.length).toBe(rows.length);
  for (const line of lines) {
    expect(line.tone).toBe("muted");
    expect(line.text).toMatch(/^Not emailed: \w+ is a demo account$/);
  }
  // The approval went to the borrower, and says so.
  const borrowerName = names[overdue.borrowerId];
  expect(lines.map((line) => line.text)).toContain(
    `Not emailed: ${borrowerName} is a demo account`,
  );
});

test("demo sends and schedules nothing, even with the automation configured", async () => {
  const secret = "a".repeat(64);
  vi.stubEnv("N8N_WEBHOOK_BASE_URL", "http://localhost:5678/webhook");
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("LENDLOOP_TO_N8N_SECRET", secret);
  vi.stubEnv("N8N_TO_LENDLOOP_SECRET", secret);
  const t = initTest();
  await t.mutation(internal.seed.demo, {});

  const scheduled = await t.run((ctx) =>
    ctx.db.system.query("_scheduled_functions").collect(),
  );
  expect(scheduled).toEqual([]);
  const { outbox } = await everything(t);
  expect(outbox.every((row) => row.status === "skipped")).toBe(true);
});

test("running demo on a later day keeps the overdue loan 3 days overdue", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const before = await counts(t);

  vi.setSystemTime(new Date("2026-12-14T09:00:00Z"));
  await t.mutation(internal.seed.demo, {});
  expect(await counts(t)).toEqual(before);

  const { loans } = await everything(t);
  const overdue = loans.filter(
    (loan) => loan.status === "approved" && loan.endDate < "2026-12-14",
  );
  expect(overdue).toHaveLength(1);
  expect(overdue[0].endDate).toBe("2026-12-11");
  expect(todayUtc(Date.now())).toBe("2026-12-14");
});

test("clear removes the seed rows and nothing else", async () => {
  const t = initTest();
  const ada = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
    givenName: "Ada",
    email: "ada@example.com",
  });
  const bob = await signUp(t, {
    subject: "user_bob",
    name: "Bob Stone",
    givenName: "Bob",
    email: "bob@example.com",
  });
  const toolId = await ada.as.mutation(api.tools.create, {
    name: "Orbital sander",
    category: "power-tools",
    condition: "good",
    description: "Comes with a dust bag.",
  });
  const loanId = await bob.as.mutation(api.loans.request, {
    toolId,
    startDate: addDays(TODAY, 2),
    endDate: addDays(TODAY, 4),
  });
  const realBefore = await everything(t);
  const realOutbox = realBefore.outbox.filter((row) => row.loanId === loanId);
  expect(realOutbox).toHaveLength(1);

  await t.mutation(internal.seed.demo, {});
  expect((await counts(t)).users).toBe(7);

  const cleared = await t.mutation(internal.seed.clear, {});
  expect(cleared).toMatchObject({ users: 5, tools: 8, loans: 5 });

  const after = await everything(t);
  expect(after.users.map((u) => u._id).sort()).toEqual(
    [ada.userId, bob.userId].sort(),
  );
  expect(after.tools.map((tool) => tool._id)).toEqual([toolId]);
  expect(after.loans.map((loan) => loan._id)).toEqual([loanId]);
  expect(after.outbox.map((row) => row._id)).toEqual(
    realOutbox.map((row) => row._id),
  );
  expect(after.users.every((u) => !u.tokenIdentifier.startsWith("seed|"))).toBe(
    true,
  );
});

// Documented behaviour of clear: a listing that belongs to a seed neighbour goes, and so does every
// loan on it, even one a real person made. The person stays.
test("clear also deletes a real user's loan on a seed listing, and keeps the user", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const bob = await signUp(t, {
    subject: "user_bob",
    name: "Bob Stone",
    givenName: "Bob",
    email: "bob@example.com",
  });
  const before = await everything(t);
  const free = before.tools.find(
    (tool) => !before.loans.some((loan) => loan.toolId === tool._id),
  )!;
  const loanId = await bob.as.mutation(api.loans.request, {
    toolId: free._id,
    startDate: addDays(TODAY, 2),
    endDate: addDays(TODAY, 4),
  });
  expect((await everything(t)).outbox.some((row) => row.loanId === loanId)).toBe(true);

  await t.mutation(internal.seed.clear, {});

  const after = await everything(t);
  expect(after.loans.some((loan) => loan._id === loanId)).toBe(false);
  expect(after.outbox.some((row) => row.loanId === loanId)).toBe(false);
  expect(after.tools).toEqual([]);
  expect(after.users.map((user) => user._id)).toEqual([bob.userId]);
});

test("clear also removes the automation records and a takedown notice of a seed listing", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const all = await everything(t);
  const overdue = all.loans.find(
    (loan) => loan.status === "approved" && loan.endDate < TODAY,
  )!;
  const loanRow = all.outbox.find((row) => row.loanId === overdue._id)!;
  const tool = all.tools[0];

  await t.run(async (ctx) => {
    await ctx.db.insert("automationEvents", {
      key: `overdue:${overdue._id}:${TODAY}`,
      kind: "reminder",
      loanId: overdue._id,
      recipientId: overdue.borrowerId,
      outcome: "sent",
    });
    // A takedown notice has a listing and no loan, so it is found through its recipient.
    const takedown = await ctx.db.insert("outbox", {
      eventId: "takedown-1",
      type: "listing_taken_down",
      toolId: tool._id,
      recipientId: tool.ownerId,
      status: "skipped",
      skipReason: "seed_user",
      attempts: 0,
    });
    await ctx.db.insert("automationEvents", {
      key: "notification:takedown-1",
      kind: "notification",
      outboxId: takedown,
      recipientId: tool.ownerId,
      outcome: "failed",
    });
  });
  expect((await everything(t)).events).toHaveLength(2);
  expect(loanRow.status).toBe("skipped");

  await t.mutation(internal.seed.clear, {});
  expect(await counts(t)).toEqual({ users: 0, tools: 0, loans: 0, outbox: 0 });
  expect((await everything(t)).events).toEqual([]);
});

test("clear on an empty deployment does nothing, and demo works again after a clear", async () => {
  const t = initTest();
  expect(await t.mutation(internal.seed.clear, {})).toMatchObject({
    users: 0,
    tools: 0,
    loans: 0,
  });
  await t.mutation(internal.seed.demo, {});
  const first = await counts(t);
  await t.mutation(internal.seed.clear, {});
  await t.mutation(internal.seed.demo, {});
  expect(await counts(t)).toEqual(first);
});

test("the seed neighbours' loans show up for an admin on the overdue loan's page", async () => {
  const t = initTest();
  await t.mutation(internal.seed.demo, {});
  const root = await signUp(t, {
    subject: "user_root",
    name: "Root Admin",
    givenName: "Root",
    email: "root@mail.test",
  });
  await t.run((ctx) => ctx.db.patch(root.userId, { role: "admin" }));
  const { loan } = loanOf(await everything(t), "Cordless drill");
  const view = await root.as.query(api.loans.get, { loanId: loan._id });
  expect(view).toMatchObject({ status: "approved", overdue: true });
});
