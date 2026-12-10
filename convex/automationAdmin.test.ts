import type { WithoutSystemFields } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { EMAIL_DAILY_CAP, emailsSentOn } from "./lib/notify";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verify } from "./lib/signing";
import type { TimelineEntry } from "./lib/timeline";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, signUp, type Tester } from "./test.helpers";

// What the app and its admins see of the automation (automationAdmin.ts): a loan's timeline, the
// health of the whole link to n8n, and the two controls an admin has, with the request that runs the
// reminders (`triggerReminders`, in automation.ts). The signed endpoints n8n calls back on are in
// http.test.ts, and sending the outbox is in outbox.test.ts.

// Every test starts at noon UTC on 10 December 2026, with every clock frozen. Time moves only when
// a test moves it, and running the queued deliveries is what moves it.
const NOW = "2026-12-10T12:00:00Z";
const TODAY = "2026-12-10";
const MINUTE = 60_000;

// "ab" and "cd" repeated 32 times: 64 lowercase hex digits, as a real secret has, but with next to
// no entropy, so a secret scanner does not take them for real keys. Keep any secret written into
// these tests that way too.
const TO_N8N_SECRET = "ab".repeat(32);
const FROM_N8N_SECRET = "cd".repeat(32);

// The four settings that switch the automation on, the way the local setup has them.
const SETTINGS = {
  N8N_WEBHOOK_BASE_URL: "http://localhost:5678/webhook",
  APP_URL: "http://localhost:3000",
  LENDLOOP_TO_N8N_SECRET: TO_N8N_SECRET,
  N8N_TO_LENDLOOP_SECRET: FROM_N8N_SECRET,
};
type SettingName = keyof typeof SETTINGS;
const SETTING_NAMES = Object.keys(SETTINGS) as SettingName[];

// Sets the four settings. A test names the ones that differ, and `undefined` leaves one unset.
function configure(change: Partial<Record<SettingName, string | undefined>> = {}) {
  for (const [name, value] of Object.entries({ ...SETTINGS, ...change })) {
    vi.stubEnv(name, value);
  }
}

// None of the four set, whatever the machine running the tests has.
function unconfigure() {
  for (const name of SETTING_NAMES) vi.stubEnv(name, undefined);
}

// The one call that leaves for n8n: where to, and what with. Nothing real is ever contacted.
const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

// What n8n says back. The body is something a failure page might say, so a test can check that it
// is never kept.
const answer = (status: number, body: string | null = null) => async () =>
  new Response(body, { status });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  fetchMock.mockReset();
  fetchMock.mockImplementation(answer(200));
  vi.stubGlobal("fetch", fetchMock);
  // A failed request to n8n is written to the log. Here it is only kept out of the test output
  // (outbox.test.ts looks at what is logged).
  vi.spyOn(console, "warn").mockImplementation(() => {});
  configure();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---- the people and the data ------------------------------------------------------------

// Real-looking addresses: the seed ones end in @example.com and are never emailed. Every name has
// a surname, so a test can check that none of them gets out.
const ADA = {
  subject: "user_ada",
  name: "Ada Lovelace",
  givenName: "Ada",
  email: "ada@lendloop.test",
};
const BOB = {
  subject: "user_bob",
  name: "Bob Stone",
  givenName: "Bob",
  email: "bob@lendloop.test",
};
const CLEO = {
  subject: "user_cleo",
  name: "Cleo Park",
  givenName: "Cleo",
  email: "cleo@lendloop.test",
};
const ROOT = {
  subject: "user_root",
  name: "Root Admin",
  givenName: "Root",
  email: "root@lendloop.test",
};
const SURNAMES = ["Lovelace", "Stone", "Park"];

const DRILL = {
  name: "Cordless drill",
  category: "power-tools",
  condition: "good",
  description: "18V with two batteries.",
} as const;

// Ada lists a drill. Bob can borrow it, Cleo is a member who has nothing to do with it, and Root is
// an admin.
async function board() {
  const t = initTest();
  const ada = await signUp(t, ADA);
  const bob = await signUp(t, BOB);
  const cleo = await signUp(t, CLEO);
  const root = await signUp(t, ROOT);
  await makeAdmin(t, root.userId);
  const toolId = await ada.as.mutation(api.tools.create, DRILL);
  return { t, ada, bob, cleo, root, toolId };
}
type Board = Awaited<ReturnType<typeof board>>;

// Bob asks for the drill for two days. Ada is the one who is told.
const ask = (
  bob: Board["bob"],
  toolId: Id<"tools">,
  startDate = "2026-12-11",
  endDate = "2026-12-12",
) => bob.as.mutation(api.loans.request, { toolId, startDate, endDate });

const outbox = (t: Tester) => t.run((ctx) => ctx.db.query("outbox").collect());
// Every report of how an email or a reminder went, and the reports there are about one email: none
// yet, or the one there can be.
const allResults = (t: Tester) =>
  t.run((ctx) => ctx.db.query("automationEvents").collect());
const resultsFor = (t: Tester, row: Doc<"outbox">) =>
  t.run((ctx) =>
    ctx.db
      .query("automationEvents")
      .withIndex("by_key", (q) => q.eq("key", `notification:${row.eventId}`))
      .collect(),
  );
const failures = (t: Tester) =>
  t.run((ctx) => ctx.db.query("automationFailures").collect());
const auditRows = (t: Tester) =>
  t.run((ctx) => ctx.db.query("auditLog").collect());
const emailsOn = (t: Tester, day: string) =>
  t.run((ctx) => emailsSentOn(ctx, day));
const health = (as: Tester) => as.query(api.automationAdmin.health, {});

// The only row, for the tests that queue exactly one.
async function theRow(t: Tester): Promise<Doc<"outbox">> {
  const rows = await outbox(t);
  expect(rows).toHaveLength(1);
  return rows[0];
}

const rowFor = async (t: Tester, id: Id<"outbox">) =>
  (await t.run((ctx) => ctx.db.get(id)))!;

const scheduled = (t: Tester) =>
  t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());

// Runs every queued delivery, and every retry those queue, to the end.
const settle = (t: Tester) => t.finishAllScheduledFunctions(vi.runAllTimers);

// Rows are put straight into their table, so a test starts from exactly the rows it describes and
// does not depend on how a row comes to be. Unless a test says otherwise a row is an approval email
// that was handed to n8n on its first try.
type RowFields = Partial<WithoutSystemFields<Doc<"outbox">>>;
function addRow(
  t: Tester,
  recipientId: Id<"users">,
  fields: RowFields = {},
): Promise<Doc<"outbox">> {
  return t.run(async (ctx) => {
    const id = await ctx.db.insert("outbox", {
      eventId: crypto.randomUUID(),
      type: "approved",
      recipientId,
      status: "delivered",
      attempts: 1,
      ...fields,
    });
    return (await ctx.db.get(id))!;
  });
}

// A loan between Ada and Bob that is already out, put straight into its table.
const addLoan = (
  t: Tester,
  { ada, bob, toolId }: Pick<Board, "ada" | "bob" | "toolId">,
) =>
  t.run((ctx) =>
    ctx.db.insert("loans", {
      toolId,
      ownerId: ada.userId,
      borrowerId: bob.userId,
      startDate: "2026-12-05",
      endDate: "2026-12-06",
      status: "approved",
    }),
  );

// A time some minutes before now.
const minutesAgo = (minutes: number) => Date.parse(NOW) - minutes * MINUTE;

// How n8n reports a notification, as the endpoint it calls back on records it.
const reportResult = (
  t: Tester,
  eventId: string,
  outcome: "sent" | "failed",
  error?: string,
) =>
  t.mutation(internal.automation.recordResult, {
    kind: "notification",
    eventId,
    outcome,
    error,
  });

const reportReminder = (
  t: Tester,
  loanId: Id<"loans">,
  outcome: "sent" | "failed",
  date = TODAY,
) =>
  t.mutation(internal.automation.recordResult, {
    kind: "reminder",
    loanId,
    date,
    outcome,
  });

const texts = (entries: TimelineEntry[] | null) =>
  entries?.map((entry) => entry.text);

// ---- the timeline of a loan -------------------------------------------------------------

// Bob asks, and the request email is handed to n8n and reported as sent. Ada approves, and that
// email is handed over and not reported yet.
async function loanWithTwoEmails() {
  const scene = await board();
  const { t, ada, bob, toolId } = scene;
  const loanId = await ask(bob, toolId);
  await settle(t);
  await reportResult(t, (await theRow(t)).eventId, "sent");
  await ada.as.mutation(api.loans.approve, { loanId });
  await settle(t);
  return { ...scene, loanId };
}

test("the owner, the borrower and an admin see a loan's emails, newest first", async () => {
  const { ada, bob, root, loanId } = await loanWithTwoEmails();

  for (const viewer of [ada, bob, root]) {
    expect(await viewer.as.query(api.automationAdmin.timeline, { loanId })).toEqual([
      expect.objectContaining({
        tone: "waiting",
        text: "Approval email to Bob handed to the automation",
      }),
      expect.objectContaining({
        tone: "done",
        text: "Request email sent to Ada",
      }),
    ]);
  }
});

test("a member who is not on the loan sees nothing, the same as for a loan that is gone", async () => {
  const { t, ada, cleo, root, loanId } = await loanWithTwoEmails();

  expect(await cleo.as.query(api.automationAdmin.timeline, { loanId })).toBeNull();

  await t.run((ctx) => ctx.db.delete(loanId));
  // Gone for everyone, the owner and an admin included, and the answer is the one the stranger got.
  for (const viewer of [cleo, ada, root]) {
    expect(await viewer.as.query(api.automationAdmin.timeline, { loanId })).toBeNull();
  }
});

test("the timeline holds the emails of that loan alone", async () => {
  const { t, ada, bob, toolId } = await board();
  const first = await ask(bob, toolId);
  const second = await ask(bob, toolId, "2026-12-20", "2026-12-21");
  await ada.as.mutation(api.loans.approve, { loanId: first });
  await settle(t);

  expect(texts(await ada.as.query(api.automationAdmin.timeline, { loanId: first }))).toEqual([
    "Approval email to Bob handed to the automation",
    "Request email to Ada handed to the automation",
  ]);
  expect(texts(await ada.as.query(api.automationAdmin.timeline, { loanId: second }))).toEqual([
    "Request email to Ada handed to the automation",
  ]);
});

test("the takedown notice is about a listing, so it is not in a loan's timeline", async () => {
  const { t, bob, root, toolId } = await board();
  const loanId = await ask(bob, toolId);
  await root.as.mutation(api.admin.removeListing, {
    toolId,
    reason: "Not a tool, a pet snake",
  });
  await settle(t);

  // Ada's takedown notice is a row with no loan, so it is not here: the request, and the notice to
  // Bob that his request was closed.
  expect(texts(await bob.as.query(api.automationAdmin.timeline, { loanId }))).toEqual([
    "Listing-removed email to Bob handed to the automation",
    "Request email to Ada handed to the automation",
  ]);
  expect((await outbox(t)).map((row) => row.type).sort()).toEqual([
    "listing_removed",
    "listing_taken_down",
    "requested",
  ]);
});

test("reminders are in the timeline with the emails, one for each day", async () => {
  const { t, ada, bob, loanId } = await loanWithTwoEmails();
  await reportReminder(t, loanId, "failed", "2026-12-09");
  await reportReminder(t, loanId, "sent");

  for (const viewer of [ada, bob]) {
    expect(await viewer.as.query(api.automationAdmin.timeline, { loanId })).toEqual([
      expect.objectContaining({ tone: "done", text: "Overdue reminder sent to Bob" }),
      expect.objectContaining({
        tone: "problem",
        text: "Overdue reminder to Bob couldn't be sent",
      }),
      expect.objectContaining({
        text: "Approval email to Bob handed to the automation",
      }),
      expect.objectContaining({ text: "Request email sent to Ada" }),
    ]);
  }
});

test("an email that n8n could not send reads as a problem", async () => {
  const { t, ada, loanId } = await loanWithTwoEmails();
  const approval = (await outbox(t)).find((row) => row.type === "approved")!;

  await reportResult(t, approval.eventId, "failed", "Resend refused it");

  expect(await ada.as.query(api.automationAdmin.timeline, { loanId })).toEqual([
    expect.objectContaining({
      tone: "problem",
      text: "Approval email to Bob couldn't be sent",
    }),
    expect.objectContaining({ tone: "done", text: "Request email sent to Ada" }),
  ]);
});

test("the timeline shows first names and nothing that identifies a person", async () => {
  const { t, ada, bob, cleo, root, loanId } = await loanWithTwoEmails();
  await reportReminder(t, loanId, "failed");
  const eventIds = (await outbox(t)).map((row) => row.eventId);

  for (const viewer of [ada, bob, root]) {
    const shown = JSON.stringify(
      await viewer.as.query(api.automationAdmin.timeline, { loanId }),
    );
    expect(shown).toContain("Ada");
    expect(shown).not.toContain("@");
    expect(shown).not.toContain("lendloop.test");
    for (const hidden of [
      ...SURNAMES,
      ada.userId,
      bob.userId,
      cleo.userId,
      root.userId,
      ...eventIds,
    ]) {
      expect(shown).not.toContain(hidden);
    }
  }
});

test("a person whose row has been deleted is called Neighbour", async () => {
  const { t, ada, bob, loanId } = await loanWithTwoEmails();
  await t.run((ctx) => ctx.db.delete(bob.userId));

  expect(texts(await ada.as.query(api.automationAdmin.timeline, { loanId }))).toEqual([
    "Approval email to Neighbour handed to the automation",
    "Request email sent to Ada",
  ]);
});

// ---- the health of the automation -------------------------------------------------------

const EMPTY_HEALTH = {
  configured: true,
  paused: false,
  emailsToday: 0,
  emailCap: 80,
  counts: { pending: 0, delivered: 0, failed: 0, paused: 0, skipped: 0 },
  awaitingReport: 0,
  failed: [],
  errors: [],
  lastReminderAt: null,
};

test("only an admin can see the health of the automation", async () => {
  const { ada, cleo } = await board();

  for (const member of [ada, cleo]) {
    await expectFail(health(member.as), "FORBIDDEN");
  }
});

test("an automation with nothing in it reports zeros, and the limit of 80 emails a day", async () => {
  const { root } = await board();

  expect(await health(root.as)).toEqual(EMPTY_HEALTH);
});

test("configured says whether all four settings are in place", async () => {
  const { root } = await board();
  expect((await health(root.as)).configured).toBe(true);

  unconfigure();
  expect((await health(root.as)).configured).toBe(false);
});

test.each(SETTING_NAMES)("configured is false while %s is missing", async (name) => {
  const { root } = await board();
  configure({ [name]: undefined });

  expect((await health(root.as)).configured).toBe(false);
});

test("paused follows the pause switch", async () => {
  const { t, root } = await board();

  await t.mutation(internal.operator.pauseNotifications, {});
  expect((await health(root.as)).paused).toBe(true);

  await t.mutation(internal.operator.resumeNotifications, {});
  expect((await health(root.as)).paused).toBe(false);
});

test("emailsToday counts today's emails, not another day's", async () => {
  const { t, root } = await board();
  await t.run(async (ctx) => {
    await ctx.db.insert("emailDays", { day: TODAY, count: 7 });
    await ctx.db.insert("emailDays", { day: "2026-12-09", count: 80 });
  });

  expect(await health(root.as)).toMatchObject({ emailsToday: 7, emailCap: 80 });
});

test("counts hold the number of rows in each status", async () => {
  const { t, ada, bob, root } = await board();
  const statuses: Array<Doc<"outbox">["status"]> = [
    "pending",
    "pending",
    "delivered",
    "delivered",
    "delivered",
    "failed",
    "paused",
    "skipped",
    "skipped",
  ];
  for (const status of statuses) await addRow(t, ada.userId, { status });
  await addRow(t, bob.userId, { status: "failed" });

  expect((await health(root.as)).counts).toEqual({
    pending: 2,
    delivered: 3,
    failed: 2,
    paused: 1,
    skipped: 2,
  });
});

// n8n takes a request and answers at once, and tells the app how the email went later. If that word
// never comes (n8n lost the run, or could not reach the app) the email reads as handed over and fine
// for ever, so the health counts the ones that have had no word 15 minutes after the handing over.
// A row from before the mark existed has none, and is counted like any other.
const awaiting = async (as: Tester) => (await health(as)).awaitingReport;

test("awaitingReport counts the emails handed to n8n 15 minutes ago or more that n8n has not reported on", async () => {
  const { t, ada, root } = await board();

  await addRow(t, ada.userId, { deliveredAt: minutesAgo(14) });
  expect(await awaiting(root.as)).toBe(0);

  // Fifteen minutes is old enough.
  await addRow(t, ada.userId, { deliveredAt: minutesAgo(15) });
  expect(await awaiting(root.as)).toBe(1);
  await addRow(t, ada.userId, { deliveredAt: minutesAgo(16) });
  expect(await awaiting(root.as)).toBe(2);
  await addRow(t, ada.userId, { deliveredAt: minutesAgo(3 * 24 * 60) });
  expect(await awaiting(root.as)).toBe(3);

  // As time goes on, the one that was 14 minutes old is counted too.
  vi.advanceTimersByTime(2 * MINUTE);
  expect(await awaiting(root.as)).toBe(4);
});

test("awaitingReport leaves out an email n8n has reported on, and rows that are not handed over", async () => {
  const { t, ada, root } = await board();
  const old = minutesAgo(60);
  // Reported on already, whichever way it went.
  await addRow(t, ada.userId, { deliveredAt: old, reportedAt: minutesAgo(30) });
  // Not delivered, so not handed to n8n, whatever else the row says.
  await addRow(t, ada.userId, { status: "pending", attempts: 1, deliveredAt: old });
  await addRow(t, ada.userId, { status: "failed", attempts: 5, deliveredAt: old });
  await addRow(t, ada.userId, { status: "paused", attempts: 0, deliveredAt: old });
  await addRow(t, ada.userId, { status: "skipped", skipReason: "daily_limit", attempts: 0 });
  // Delivered, but with no time for it: its age cannot be told, so it is not counted.
  await addRow(t, ada.userId, { status: "delivered" });
  expect(await awaiting(root.as)).toBe(0);

  await addRow(t, ada.userId, { deliveredAt: old });
  expect(await awaiting(root.as)).toBe(1);
});

test.each(["sent", "failed"] as const)(
  "a report that an email %s is the word back: it is no longer awaited, and the first word is the one that counts",
  async (outcome) => {
    const { t, ada, root } = await board();
    const row = await addRow(t, ada.userId, { deliveredAt: minutesAgo(30) });
    expect(row.reportedAt).toBeUndefined();
    expect(await awaiting(root.as)).toBe(1);

    await reportResult(t, row.eventId, outcome, outcome === "failed" ? "Resend said no" : undefined);

    const reported = await rowFor(t, row._id);
    // The time of the report, to within the few milliseconds the test runner's own clock moves on.
    expect(Math.abs(reported.reportedAt! - Date.now())).toBeLessThanOrEqual(5);
    expect(await awaiting(root.as)).toBe(0);

    // The same report again, and the other outcome after it, an hour later: nothing changes.
    vi.setSystemTime(new Date("2026-12-10T13:00:00Z"));
    await reportResult(t, row.eventId, outcome);
    await reportResult(t, row.eventId, outcome === "sent" ? "failed" : "sent");
    expect((await rowFor(t, row._id)).reportedAt).toBe(reported.reportedAt);
  },
);

test("a report about a reminder, or about an email that is not there, marks no row", async () => {
  const scene = await board();
  const { t, ada, root } = scene;
  const row = await addRow(t, ada.userId, { deliveredAt: minutesAgo(30) });
  const loanId = await addLoan(t, scene);

  await reportReminder(t, loanId, "sent");
  expect(
    await t.mutation(internal.automation.recordResult, {
      kind: "notification",
      eventId: "nobody-sent-this",
      outcome: "sent",
    }),
  ).toBe("not_found");

  expect((await rowFor(t, row._id)).reportedAt).toBeUndefined();
  expect(await awaiting(root.as)).toBe(1);
});

// A drill, a loan on it, and the three kinds of email an admin can send again, each at a time that
// decides where it stands in the list. The times are minutes before now.
async function aListOfProblems() {
  const scene = await board();
  const { t, ada, bob, toolId } = scene;
  const loanId = await addLoan(t, scene);
  const about = { loanId, toolId };

  // Every try failed.
  const failed = await addRow(t, ada.userId, {
    ...about,
    type: "requested",
    status: "failed",
    attempts: 5,
    lastError: "HTTP 503",
    lastAttemptAt: minutesAgo(30),
  });
  // Handed to n8n, which then said it could not send it.
  const unsent = await addRow(t, bob.userId, {
    ...about,
    lastAttemptAt: minutesAgo(10),
  });
  await reportResult(t, unsent.eventId, "failed", "Resend refused it");
  // Turned away by the day's limit, so it was never tried.
  const limited = await addRow(t, bob.userId, {
    ...about,
    type: "returned",
    status: "skipped",
    skipReason: "daily_limit",
    attempts: 0,
  });
  return { ...scene, loanId, failed, unsent, limited };
}

test("failed lists every email an admin can send again, newest first, with why it stopped", async () => {
  const { root, failed, unsent, limited } = await aListOfProblems();

  expect((await health(root.as)).failed).toEqual([
    {
      outboxId: limited._id,
      // Never tried, so it is dated by when it was queued.
      at: limited._creationTime,
      label: "Return receipt",
      toolName: "Cordless drill",
      attempts: 0,
      lastError: "daily limit reached",
    },
    {
      outboxId: unsent._id,
      at: unsent.lastAttemptAt,
      label: "Approval email",
      toolName: "Cordless drill",
      attempts: 1,
      lastError: "Resend refused it",
    },
    {
      outboxId: failed._id,
      at: failed.lastAttemptAt,
      label: "Request email",
      toolName: "Cordless drill",
      attempts: 5,
      lastError: "HTTP 503",
    },
  ]);
});

// What an admin has no use for in that list: emails that are fine, that are on their way, or that
// were left unsent on purpose.
test("failed leaves out emails that are fine, on their way or left unsent on purpose", async () => {
  const { t, ada, bob, root, loanId, toolId } = await aListOfProblems();
  const about = { loanId, toolId };
  const sent = await addRow(t, ada.userId, about);
  await reportResult(t, sent.eventId, "sent");
  await addRow(t, ada.userId, about);
  await addRow(t, ada.userId, { ...about, status: "paused", attempts: 0 });
  await addRow(t, ada.userId, { ...about, status: "pending", attempts: 0 });
  await addRow(t, ada.userId, { ...about, status: "pending", attempts: 3, lastError: "timeout" });
  await addRow(t, ada.userId, { ...about, status: "skipped", skipReason: "seed_user", attempts: 0 });
  await addRow(t, ada.userId, { ...about, status: "skipped", skipReason: "no_email", attempts: 0 });
  // An email an admin sent again is waiting, and the failure of the earlier try is old news.
  const again = await addRow(t, bob.userId, { ...about, status: "pending", attempts: 0 });
  await reportResult(t, again.eventId, "failed", "Resend refused it");
  // A failed reminder is a result of another kind, and a result for a row that is gone has none.
  await reportReminder(t, loanId, "failed");
  const gone = await addRow(t, bob.userId, about);
  await reportResult(t, gone.eventId, "failed", "Resend refused it");
  await t.run((ctx) => ctx.db.delete(gone._id));

  expect((await health(root.as)).failed.map((item) => item.label)).toEqual([
    "Return receipt",
    "Approval email",
    "Request email",
  ]);
});

test("failed does not list an email once n8n has reported it sent", async () => {
  const { t, root, unsent } = await aListOfProblems();

  await reportResult(t, unsent.eventId, "sent");

  expect((await health(root.as)).failed.map((item) => item.outboxId)).not.toContain(
    unsent._id,
  );
});

test("failed says no reason was given when there is none to give", async () => {
  const { t, ada, root, toolId } = await board();
  // A row that failed without an error on it, and an email n8n reported without one.
  const failed = await addRow(t, ada.userId, { toolId, status: "failed", attempts: 5 });
  expect(failed.lastError).toBeUndefined();
  const unsent = await addRow(t, ada.userId, { toolId });
  await reportResult(t, unsent.eventId, "failed");

  expect((await health(root.as)).failed.map((item) => item.lastError)).toEqual([
    "no reason given",
    "no reason given",
  ]);
});

test("failed names the listing from the row, from its loan, or as a removed listing", async () => {
  const { t, ada, bob, root, loanId } = await aListOfProblems();
  // Queued before rows carried a tool: the loan has it.
  await addRow(t, bob.userId, {
    loanId,
    status: "failed",
    attempts: 5,
    lastError: "timeout",
    lastAttemptAt: minutesAgo(1),
  });
  // A listing whose row is gone.
  const lostTool = await t.run(async (ctx) => {
    const id = await ctx.db.insert("tools", {
      ownerId: ada.userId,
      name: "Hedge trimmer",
      category: "garden",
      condition: "fair",
      description: "Petrol.",
    });
    await ctx.db.delete(id);
    return id;
  });
  await addRow(t, bob.userId, {
    toolId: lostTool,
    status: "failed",
    attempts: 5,
    lastError: "timeout",
    lastAttemptAt: minutesAgo(2),
  });

  const names = (await health(root.as)).failed
    .filter((item) => item.lastError === "timeout")
    .map((item) => item.toolName);

  expect(names).toEqual(["Cordless drill", "Removed listing"]);
});

test("failed holds the 20 newest of all three kinds together", async () => {
  const { t, ada, bob, root, toolId } = await board();
  // Failed rows 2, 4 ... 24 minutes ago, and emails n8n could not send 1, 3 ... 23 minutes ago.
  for (let i = 1; i <= 12; i++) {
    await addRow(t, ada.userId, {
      toolId,
      status: "failed",
      attempts: 5,
      lastError: "HTTP 503",
      lastAttemptAt: minutesAgo(2 * i),
    });
    const unsent = await addRow(t, bob.userId, {
      toolId,
      lastAttemptAt: minutesAgo(2 * i - 1),
    });
    await reportResult(t, unsent.eventId, "failed", "Resend refused it");
  }

  const result = await health(root.as);

  // The newest 20 are the ones from 1 to 20 minutes ago, one kind and the other by turns.
  expect(result.failed.map((item) => item.at)).toEqual(
    Array.from({ length: 20 }, (_, i) => minutesAgo(i + 1)),
  );
  expect(result.failed.map((item) => item.lastError)).toEqual(
    Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? "Resend refused it" : "HTTP 503",
    ),
  );
  expect(result.counts).toMatchObject({ failed: 12, delivered: 12 });
});

const addFailure = (t: Tester, fields: { executionId: string; node?: string; message: string }) =>
  t.run((ctx) =>
    ctx.db.insert("automationFailures", {
      workflow: "LendLoop notifications",
      ...fields,
    }),
  );

test("errors hold the 20 newest failed runs of the workflows, newest first", async () => {
  const { t, root } = await board();
  for (let i = 0; i < 25; i++) {
    await addFailure(t, {
      executionId: `run-${i}`,
      node: "Send email",
      message: `The email service said no (${i})`,
    });
  }

  const { errors } = await health(root.as);

  expect(errors).toHaveLength(20);
  expect(errors[0]).toEqual({
    id: expect.any(String),
    at: expect.any(Number),
    workflow: "LendLoop notifications",
    node: "Send email",
    message: "The email service said no (24)",
  });
  expect(errors.map((error) => error.message)).toEqual(
    Array.from({ length: 20 }, (_, i) => `The email service said no (${24 - i})`),
  );
  const times = errors.map((error) => error.at);
  expect([...times].sort((a, b) => b - a)).toEqual(times);
});

test("a failed run that n8n gave no node for has none in the list", async () => {
  const { t, root } = await board();
  await addFailure(t, { executionId: "run-1", message: "The email service said no" });

  expect((await health(root.as)).errors).toEqual([
    {
      id: expect.any(String),
      at: expect.any(Number),
      workflow: "LendLoop notifications",
      message: "The email service said no",
    },
  ]);
});

test("lastReminderAt is when the newest reminder result was recorded", async () => {
  const { t, root, ada, bob, toolId } = await board();
  expect((await health(root.as)).lastReminderAt).toBeNull();

  const loanId = await addLoan(t, { ada, bob, toolId });
  await reportReminder(t, loanId, "sent", "2026-12-08");
  await reportReminder(t, loanId, "failed", "2026-12-09");
  // A result for an email is not a reminder, even when it is the newest record of all.
  const email = await addRow(t, bob.userId, { loanId, toolId });
  await reportResult(t, email.eventId, "sent");

  const reminders = (
    await t.run((ctx) => ctx.db.query("automationEvents").collect())
  ).filter((record) => record.kind === "reminder");
  expect(reminders).toHaveLength(2);
  expect((await health(root.as)).lastReminderAt).toBe(
    Math.max(...reminders.map((record) => record._creationTime)),
  );
});

test("the health shows no address, surname, person or event id", async () => {
  const { t, ada, bob, cleo, root, loanId } = await aListOfProblems();
  await reportReminder(t, loanId, "sent");
  await addFailure(t, {
    executionId: "run-1",
    node: "Send email",
    message: "The email service said no",
  });
  const eventIds = (await outbox(t)).map((row) => row.eventId);

  const shown = JSON.stringify(await health(root.as));

  expect(shown).toContain("Request email");
  expect(shown).not.toContain("@");
  expect(shown).not.toContain("lendloop.test");
  for (const hidden of [
    ...SURNAMES,
    ada.userId,
    bob.userId,
    cleo.userId,
    root.userId,
    ...eventIds,
  ]) {
    expect(shown).not.toContain(hidden);
  }
});

// ---- sending an email again -------------------------------------------------------------

// Every try at the request email failed, so the row is failed. n8n is back by the time the admin
// looks, so an answer from it is a success.
async function aFailedEmail() {
  const scene = await board();
  fetchMock.mockImplementation(answer(503));
  await ask(scene.bob, scene.toolId);
  await settle(scene.t);
  const row = await theRow(scene.t);
  expect(row).toMatchObject({ status: "failed", attempts: 5 });
  expect(fetchMock).toHaveBeenCalledTimes(5);
  fetchMock.mockReset();
  fetchMock.mockImplementation(answer(200));
  return { ...scene, row };
}

// The request email was handed to n8n, which reported that it could not send it.
async function anEmailThatCouldNotBeSent() {
  const scene = await board();
  await ask(scene.bob, scene.toolId);
  await settle(scene.t);
  const row = await theRow(scene.t);
  await reportResult(scene.t, row.eventId, "failed", "Resend refused it");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fetchMock.mockClear();
  return { ...scene, row };
}

// The day's emails were used up when the request email came to be sent, so it was turned away.
async function anEmailTheLimitTurnedAway() {
  const scene = await board();
  await scene.t.run((ctx) =>
    ctx.db.insert("emailDays", { day: TODAY, count: EMAIL_DAILY_CAP }),
  );
  await ask(scene.bob, scene.toolId);
  await settle(scene.t);
  const row = await theRow(scene.t);
  expect(row).toMatchObject({ status: "skipped", skipReason: "daily_limit" });
  return { ...scene, row };
}

const sentBody = (call: number): Record<string, unknown> =>
  JSON.parse(String(fetchMock.mock.calls[call][1].body));

// Whether the request that left for n8n as call number `call` is signed for `path` with `secret`,
// the way n8n checks it: from the headers, the body and the clock.
async function signatureOf(call: number, path: string, secret: string) {
  const { body, headers } = fetchMock.mock.calls[call][1];
  const sent = headers as Record<string, string>;
  return await verify(
    secret,
    {
      method: "POST",
      path,
      body: String(body),
      timestamp: sent[TIMESTAMP_HEADER],
      signature: sent[SIGNATURE_HEADER],
    },
    Date.now(),
  );
}

test("an admin sends a failed email again, and it goes out as a new send", async () => {
  const { t, root, row } = await aFailedEmail();
  expect(await emailsOn(t, TODAY)).toBe(1);

  expect(
    await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id }),
  ).toBeNull();

  const waiting = await rowFor(t, row._id);
  expect(waiting).toMatchObject({ status: "pending", attempts: 0, retries: 1 });
  expect(waiting.lastError).toBeUndefined();
  expect(waiting.skipReason).toBeUndefined();
  expect(fetchMock).not.toHaveBeenCalled();

  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  // The same event, and a send of its own: the email service would answer a repeat of the first
  // from its memory of it.
  expect(sentBody(0)).toMatchObject({
    eventId: row.eventId,
    idempotencyKey: `${row.eventId}:retry-1`,
    template: "loan_requested",
  });
  expect(await rowFor(t, row._id)).toMatchObject({
    status: "delivered",
    attempts: 1,
    retries: 1,
  });
});

test("sending it again starts from no tries, so it counts against the day's emails again", async () => {
  const { t, root, row } = await aFailedEmail();
  expect(await emailsOn(t, TODAY)).toBe(1);

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  // Nothing is counted until the row is claimed, which is the start of the first try.
  expect((await rowFor(t, row._id)).attempts).toBe(0);
  expect(await emailsOn(t, TODAY)).toBe(1);
  await t.mutation(internal.outbox.claim, { outboxId: row._id });
  expect(await emailsOn(t, TODAY)).toBe(2);
  // And the claim is the start of an attempt, which is counted when it has an answer.
  expect((await rowFor(t, row._id)).attempts).toBe(0);
});

test("a retry is turned away by the day's limit like any other email", async () => {
  const { t, root, row } = await aFailedEmail();
  await t.run(async (ctx) => {
    const day = (await ctx.db.query("emailDays").collect())[0];
    await ctx.db.patch(day._id, { count: EMAIL_DAILY_CAP });
  });

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });
  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await rowFor(t, row._id)).toMatchObject({
    status: "skipped",
    skipReason: "daily_limit",
    attempts: 0,
    retries: 1,
  });
  expect(await emailsOn(t, TODAY)).toBe(EMAIL_DAILY_CAP);
});

test("an admin sends an email that n8n could not send again", async () => {
  const { t, root, row } = await anEmailThatCouldNotBeSent();
  expect((await health(root.as)).failed.map((item) => item.outboxId)).toEqual([
    row._id,
  ]);

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  const waiting = await rowFor(t, row._id);
  expect(waiting).toMatchObject({ status: "pending", attempts: 0, retries: 1 });
  // It is waiting again, so it has not been delivered.
  expect(waiting.deliveredAt).toBeUndefined();
  // It is waiting, so it is not one to send again, and its old result says nothing of the new try.
  expect((await health(root.as)).failed).toEqual([]);
  expect((await health(root.as)).counts).toMatchObject({ pending: 1, delivered: 0 });

  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(sentBody(0)).toMatchObject({ idempotencyKey: `${row.eventId}:retry-1` });
  const delivered = await rowFor(t, row._id);
  expect(delivered).toMatchObject({ status: "delivered", attempts: 1 });
  expect(delivered.deliveredAt).toEqual(expect.any(Number));
  expect(await emailsOn(t, TODAY)).toBe(2);
});

// The report of the earlier try goes when the email is sent again. Left on file, it would still be
// there when the row is delivered again, which is at once (n8n takes the request and answers 202), and
// for the seconds before n8n reports the new try the email would read as a failure again, with a
// button to send it a third time.
test("an email sent again has no old failure on file, so it reads as handed over until n8n reports", async () => {
  const { t, ada, root, row } = await anEmailThatCouldNotBeSent();
  expect(await resultsFor(t, row)).toEqual([
    expect.objectContaining({ outcome: "failed", error: "Resend refused it" }),
  ]);
  fetchMock.mockImplementation(answer(202));

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  // The failure goes with the retry itself, not only when the new try is made.
  expect(await resultsFor(t, row)).toEqual([]);
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await rowFor(t, row._id)).toMatchObject({ status: "delivered", attempts: 1 });
  expect(await resultsFor(t, row)).toEqual([]);
  expect((await health(root.as)).failed).toEqual([]);
  expect(
    texts(await ada.as.query(api.automationAdmin.timeline, { loanId: row.loanId! })),
  ).toEqual(["Request email to Ada handed to the automation"]);
});

// The report of the earlier try says nothing of the new one, so the mark that n8n reported goes with
// it: the new send is awaited like any other, and a report of it marks the row again.
test("an email sent again is awaited again: the mark that n8n reported goes, and returns with the new report", async () => {
  const { t, root, row } = await anEmailThatCouldNotBeSent();
  expect((await rowFor(t, row._id)).reportedAt).toEqual(expect.any(Number));

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  expect(await rowFor(t, row._id)).not.toHaveProperty("reportedAt");
  await settle(t);
  expect(await rowFor(t, row._id)).toMatchObject({ status: "delivered", attempts: 1 });
  expect(await awaiting(root.as)).toBe(0);
  // Fifteen minutes on, with no word from n8n about the new send.
  vi.advanceTimersByTime(16 * MINUTE);
  expect(await awaiting(root.as)).toBe(1);

  await reportResult(t, row.eventId, "sent");

  expect((await rowFor(t, row._id)).reportedAt).toEqual(expect.any(Number));
  expect(await awaiting(root.as)).toBe(0);
});

test("n8n's report of the new send is a record of its own, and the one on file", async () => {
  const { t, ada, root, row } = await anEmailThatCouldNotBeSent();
  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });
  await settle(t);

  await reportResult(t, row.eventId, "sent");

  expect(await resultsFor(t, row)).toEqual([
    expect.objectContaining({ outcome: "sent", outboxId: row._id }),
  ]);
  expect(
    texts(await ada.as.query(api.automationAdmin.timeline, { loanId: row.loanId! })),
  ).toEqual(["Request email sent to Ada"]);
  expect((await health(root.as)).failed).toEqual([]);
});

test("if the new send fails too, its failure is the one on file, with its own error", async () => {
  const { t, ada, root, row } = await anEmailThatCouldNotBeSent();
  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });
  await settle(t);

  await reportResult(t, row.eventId, "failed", "Resend refused it again");

  expect(await resultsFor(t, row)).toEqual([
    expect.objectContaining({ outcome: "failed", error: "Resend refused it again" }),
  ]);
  expect((await health(root.as)).failed).toEqual([
    expect.objectContaining({ outboxId: row._id, lastError: "Resend refused it again" }),
  ]);
  expect(
    texts(await ada.as.query(api.automationAdmin.timeline, { loanId: row.loanId! })),
  ).toEqual(["Request email to Ada couldn't be sent"]);
});

// An email that has no failure on file has nothing of its own to clear, so sending it again must not
// touch the results of any other email, or of a reminder.
test.each([
  { what: "an email that failed outright", setup: aFailedEmail },
  { what: "an email the day's limit turned away", setup: anEmailTheLimitTurnedAway },
])("$what is sent again, and no result is deleted", async ({ setup }) => {
  const { t, bob, root, row } = await setup();
  const about = { loanId: row.loanId, toolId: row.toolId };
  const failedOther = await addRow(t, bob.userId, about);
  await reportResult(t, failedOther.eventId, "failed", "Resend refused it");
  const sentOther = await addRow(t, bob.userId, about);
  await reportResult(t, sentOther.eventId, "sent");
  await reportReminder(t, row.loanId!, "failed");
  const before = await allResults(t);
  expect(before).toHaveLength(3);
  expect(await resultsFor(t, row)).toEqual([]);

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  expect(await rowFor(t, row._id)).toMatchObject({
    status: "pending",
    attempts: 0,
    retries: 1,
  });
  expect(await allResults(t)).toEqual(before);
});

// The reports n8n makes about a try that timed out here are on file for a row that failed outright.
test("sending an email again deletes the failure on file for it, even when the row failed outright", async () => {
  const { t, root, row } = await aFailedEmail();
  await reportResult(t, row.eventId, "failed", "Resend refused it");

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  expect(await resultsFor(t, row)).toEqual([]);
});

// n8n can be slow. This app gives up on its answer and tries five times, so the row fails, and n8n
// goes on to send the email and says so. Sending that email again would be a second real email, under
// a new key that the email service would not take for a repeat. So it is refused, and the report that
// it was sent stays as it was.
test("an email that failed outright and that n8n then reported sent is not sent again", async () => {
  const { t, root, row } = await aFailedEmail();
  await reportResult(t, row.eventId, "sent");
  // The row as n8n's report left it, which is what the refusal has to leave it as.
  const reported = await rowFor(t, row._id);
  const reports = await resultsFor(t, row);
  const queued = (await scheduled(t)).length;

  const message = await expectFail(
    root.as.mutation(api.automationAdmin.retry, { outboxId: row._id }),
    "CONFLICT",
  );

  expect(message).toBe("That email was already sent.");
  expect(await rowFor(t, row._id)).toEqual(reported);
  expect(await resultsFor(t, row)).toEqual(reports);
  expect(reports).toEqual([expect.objectContaining({ outcome: "sent" })]);
  expect(await auditRows(t)).toEqual([]);
  expect(await scheduled(t)).toHaveLength(queued);
  expect(await emailsOn(t, TODAY)).toBe(1);
});

test("an admin sends an email that the day's limit turned away again, once there is room", async () => {
  const { t, root, row } = await anEmailTheLimitTurnedAway();
  expect((await health(root.as)).failed).toEqual([
    expect.objectContaining({ outboxId: row._id, lastError: "daily limit reached" }),
  ]);

  // The next day, with room for it.
  vi.setSystemTime(new Date("2026-12-11T09:00:00Z"));
  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });
  const waiting = await rowFor(t, row._id);
  expect(waiting).toMatchObject({ status: "pending", attempts: 0, retries: 1 });
  expect(waiting.skipReason).toBeUndefined();
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await rowFor(t, row._id)).toMatchObject({ status: "delivered", attempts: 1 });
  expect(await emailsOn(t, "2026-12-11")).toBe(1);
  expect(await emailsOn(t, TODAY)).toBe(EMAIL_DAILY_CAP);
  expect((await health(root.as)).failed).toEqual([]);
});

// What an admin cannot send again: an email that is waiting, on its way, or fine, and one that was
// left unsent for a reason that sending it again would not change.
test.each<{ what: string; fields: RowFields; result?: "sent" | "failed" }>([
  { what: "waiting for its first try", fields: { status: "pending", attempts: 0 } },
  {
    what: "waiting for its next try",
    fields: { status: "pending", attempts: 2, lastError: "HTTP 503" },
  },
  { what: "handed to n8n with no result yet", fields: { status: "delivered" } },
  { what: "reported sent", fields: { status: "delivered" }, result: "sent" },
  // A report that it was sent decides it, whatever the row says: the email went.
  {
    what: "failed outright and then reported sent",
    fields: { status: "failed", attempts: 5, lastError: "timeout" },
    result: "sent",
  },
  {
    what: "turned away by the day's limit and then reported sent",
    fields: { status: "skipped", skipReason: "daily_limit", attempts: 0 },
    result: "sent",
  },
  { what: "on hold while notifications are paused", fields: { status: "paused", attempts: 0 } },
  {
    what: "skipped for a demo account",
    fields: { status: "skipped", skipReason: "seed_user", attempts: 0 },
  },
  {
    what: "skipped for want of an address",
    fields: { status: "skipped", skipReason: "no_email", attempts: 0 },
  },
])("an email that is $what is not sent again", async ({ fields, result }) => {
  const { t, ada, root } = await board();
  const added = await addRow(t, ada.userId, fields);
  if (result !== undefined) await reportResult(t, added.eventId, result);
  // As it stands once n8n has reported, which is what the refusal has to leave it as.
  const row = await rowFor(t, added._id);

  await expectFail(
    root.as.mutation(api.automationAdmin.retry, { outboxId: row._id }),
    "CONFLICT",
  );

  expect(await rowFor(t, row._id)).toEqual(row);
  expect(await auditRows(t)).toEqual([]);
  expect(await scheduled(t)).toEqual([]);
});

test("an email that is already waiting to be sent again is not queued twice", async () => {
  const { t, root, row } = await aFailedEmail();
  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  await expectFail(
    root.as.mutation(api.automationAdmin.retry, { outboxId: row._id }),
    "CONFLICT",
  );

  expect((await rowFor(t, row._id)).retries).toBe(1);
  expect(await auditRows(t)).toHaveLength(1);
  await settle(t);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("each time an email is sent again counts, and sends it as a send of its own", async () => {
  const { t, root, row } = await aFailedEmail();
  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });
  await settle(t);
  // It fails again, and goes to the admin's list again.
  await t.run((ctx) => ctx.db.patch(row._id, { status: "failed", attempts: 5 }));

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(sentBody(0).idempotencyKey).toBe(`${row.eventId}:retry-1`);
  expect(sentBody(1).idempotencyKey).toBe(`${row.eventId}:retry-2`);
  expect((await rowFor(t, row._id)).retries).toBe(2);
});

test("only an admin can send an email again", async () => {
  const { t, ada, bob, row } = await aFailedEmail();

  for (const member of [ada, bob]) {
    await expectFail(
      member.as.mutation(api.automationAdmin.retry, { outboxId: row._id }),
      "FORBIDDEN",
    );
  }

  expect(await rowFor(t, row._id)).toEqual(row);
  expect(await auditRows(t)).toEqual([]);
});

test("an email that is gone cannot be sent again", async () => {
  const { t, root, row } = await aFailedEmail();
  await t.run((ctx) => ctx.db.delete(row._id));

  await expectFail(
    root.as.mutation(api.automationAdmin.retry, { outboxId: row._id }),
    "NOT_FOUND",
  );

  expect(await auditRows(t)).toEqual([]);
});

test("sending an email again is written to the audit log, under its loan", async () => {
  const { t, root, row } = await aFailedEmail();

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  expect(await auditRows(t)).toEqual([
    expect.objectContaining({
      actorId: root.userId,
      action: "automation.retried",
      targetType: "loan",
      targetId: row.loanId,
    }),
  ]);
});

test("a takedown notice has no loan, so it is logged under its listing", async () => {
  const { t, ada, root, toolId } = await board();
  const row = await addRow(t, ada.userId, {
    type: "listing_taken_down",
    toolId,
    status: "failed",
    attempts: 5,
    lastError: "timeout",
  });

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });

  expect(await auditRows(t)).toEqual([
    expect.objectContaining({
      actorId: root.userId,
      action: "automation.retried",
      targetType: "tool",
      targetId: toolId,
    }),
  ]);
  expect((await health(root.as)).counts.pending).toBe(1);
});

test("an email sent again while the automation is off waits, and the sweep sends it once it is on", async () => {
  const { t, root, row } = await aFailedEmail();
  unconfigure();

  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });
  await settle(t);

  expect(await rowFor(t, row._id)).toMatchObject({ status: "pending", attempts: 0 });
  expect(await scheduled(t)).toHaveLength(5);
  expect(fetchMock).not.toHaveBeenCalled();

  configure();
  vi.advanceTimersByTime(16 * MINUTE);
  await t.mutation(internal.outbox.sweep, {});
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await rowFor(t, row._id)).toMatchObject({ status: "delivered", attempts: 1 });
});

// The sweep takes a row for lost once its next try, or its queueing when it has had no try, is 15
// minutes past. A row that was queued long ago and has only just been sent again has a try due now,
// so the sweep leaves it to the delivery that was queued for it.
test("the sweep leaves an email that was just sent again alone, however old the email is", async () => {
  const { t, root, row } = await aFailedEmail();
  // A day later. The row was queued, and tried, long ago.
  vi.setSystemTime(new Date("2026-12-11T12:00:00Z"));
  await root.as.mutation(api.automationAdmin.retry, { outboxId: row._id });
  const queued = (await scheduled(t)).length;

  await t.mutation(internal.outbox.sweep, {});

  expect(await scheduled(t)).toHaveLength(queued);
});

// ---- running the reminders now ----------------------------------------------------------

const REMINDERS_URL = "http://localhost:5678/webhook/lendloop-run-reminders";

// The failure rows a request that went wrong leaves, with the parts that are different each time
// left to the test to check.
const trigger = expect.stringMatching(
  /^trigger:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
);

test("an admin runs the reminders, and n8n is asked with a signed request", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const { t, root } = await board();

  expect(await root.as.mutation(api.automationAdmin.runReminders, {})).toBeNull();
  // The mutation only queues the request: it is sent by a run of its own.
  expect(fetchMock).not.toHaveBeenCalled();
  expect((await scheduled(t)).map((job) => job.name)).toEqual([
    expect.stringContaining("triggerReminders"),
  ]);
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe(REMINDERS_URL);
  expect(init.method).toBe("POST");
  // Ten seconds, and no more, for n8n to answer, and a redirect is not followed.
  expect(timeout).toHaveBeenCalledWith(10_000);
  expect(init.signal).toBeInstanceOf(AbortSignal);
  expect(init.redirect).toBe("manual");
  const headers = init.headers as Record<string, string>;
  expect(headers["Content-Type"]).toBe("application/json");

  // The time of the request, and nothing else.
  const sent = sentBody(0);
  expect(Object.keys(sent)).toEqual(["requestedAt"]);
  expect(Math.abs(Number(sent.requestedAt) - Date.parse(NOW))).toBeLessThan(1000);

  const path = "/webhook/lendloop-run-reminders";
  expect(await signatureOf(0, path, TO_N8N_SECRET)).toEqual({ ok: true });
  // And only that secret's: the one for requests the other way does not fit.
  expect(await signatureOf(0, path, FROM_N8N_SECRET)).toEqual({
    ok: false,
    reason: "mismatch",
  });
  // Nor does the signature fit another path.
  expect(await signatureOf(0, "/webhook/lendloop-loan-event", TO_N8N_SECRET)).toEqual({
    ok: false,
    reason: "mismatch",
  });
  expect(await failures(t)).toEqual([]);
});

test("running the reminders is written to the audit log", async () => {
  const { t, root } = await board();

  await root.as.mutation(api.automationAdmin.runReminders, {});

  expect(await auditRows(t)).toEqual([
    expect.objectContaining({
      actorId: root.userId,
      action: "automation.reminders_run",
      targetType: "automation",
      targetId: "reminders",
    }),
  ]);
});

// A setting that is pasted into the dashboard can bring a space or a newline with it, and an address
// can end in more than one slash. All of those are taken off, so the address is used as it was meant.
test.each([
  { what: "one slash at the end", value: "http://localhost:5678/webhook/" },
  { what: "two slashes at the end", value: "http://localhost:5678/webhook//" },
  { what: "a space and a newline after it", value: "http://localhost:5678/webhook \n" },
  { what: "a slash, then a newline", value: "http://localhost:5678/webhook/\n" },
  { what: "spaces and a newline round it", value: "\n  http://localhost:5678/webhook/  " },
])("the address of n8n with $what is the same address", async ({ value }) => {
  configure({ N8N_WEBHOOK_BASE_URL: value });
  const { t, root } = await board();
  expect((await health(root.as)).configured).toBe(true);

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  expect(fetchMock.mock.calls[0][0]).toBe(REMINDERS_URL);
  // The signed path is the one that was sent to, so the slash does not double up in it either.
  expect(
    await signatureOf(0, "/webhook/lendloop-run-reminders", TO_N8N_SECRET),
  ).toEqual({ ok: true });
  expect(await failures(t)).toEqual([]);
});

// The scheme is what makes it an address: without one, the setting is not set.
test.each([
  { what: "the address of n8n", name: "N8N_WEBHOOK_BASE_URL", value: "localhost:5678/webhook" },
  { what: "the address of n8n", name: "N8N_WEBHOOK_BASE_URL", value: "ftp://localhost/webhook" },
  { what: "the address of n8n", name: "N8N_WEBHOOK_BASE_URL", value: "https://" },
  { what: "the address of the app", name: "APP_URL", value: "localhost:3000" },
] as const)("$what given as $value is not an address, so nothing is sent, and that is a failure", async ({ name, value }) => {
  const { t, root } = await board();
  configure({ [name]: value });
  expect((await health(root.as)).configured).toBe(false);

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await failures(t)).toEqual([
    expect.objectContaining({ workflow: "Run reminders now", message: "not configured" }),
  ]);
});

test("only an admin can run the reminders", async () => {
  const { t, ada, cleo } = await board();

  for (const member of [ada, cleo]) {
    await expectFail(member.as.mutation(api.automationAdmin.runReminders, {}), "FORBIDDEN");
  }

  expect(await auditRows(t)).toEqual([]);
  expect(await scheduled(t)).toEqual([]);
});

test("an admin may run the reminders six times in an hour, and the seventh is refused", async () => {
  const { t, cleo, root } = await board();
  await makeAdmin(t, cleo.userId);

  for (let i = 0; i < 6; i++) {
    await root.as.mutation(api.automationAdmin.runReminders, {});
  }
  const message = await expectFail(
    root.as.mutation(api.automationAdmin.runReminders, {}),
    "RATE_LIMITED",
  );
  expect(message).toMatch(/Try again in \d+ minutes?\./);

  // The refused one is not logged or queued, and the limit is each admin's own.
  expect(await auditRows(t)).toHaveLength(6);
  expect(await scheduled(t)).toHaveLength(6);
  await cleo.as.mutation(api.automationAdmin.runReminders, {});

  // It ends with the hour.
  vi.setSystemTime(new Date("2026-12-10T13:30:00Z"));
  await root.as.mutation(api.automationAdmin.runReminders, {});
  expect(await auditRows(t)).toHaveLength(8);
});

test("a 500 from n8n is one failure, with no more than the status in it", async () => {
  const { t, root } = await board();
  fetchMock.mockImplementation(answer(500, "Server error for ada@lendloop.test"));

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  // Not tried again: the admin presses the button again if they want it.
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await failures(t)).toEqual([
    expect.objectContaining({
      workflow: "Run reminders now",
      executionId: trigger,
      message: "HTTP 500",
    }),
  ]);
  expect(JSON.stringify(await failures(t))).not.toMatch(/ada@|Server error/);
});

test("each failed run is a failure of its own", async () => {
  const { t, root } = await board();
  fetchMock.mockImplementation(answer(500));

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  const rows = await failures(t);
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.executionId)).size).toBe(2);
});

test("a failed run shows in the health with the workflow it was", async () => {
  const { t, root } = await board();
  fetchMock.mockImplementation(answer(503));

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  expect((await health(root.as)).errors).toEqual([
    {
      id: expect.any(String),
      at: expect.any(Number),
      workflow: "Run reminders now",
      message: "HTTP 503",
    },
  ]);
});

test.each([
  { what: "an answer of 404", fails: () => answer(404)(), error: "HTTP 404" },
  { what: "a redirect", fails: () => answer(302)(), error: "HTTP 302" },
  {
    what: "a timeout",
    fails: () =>
      Promise.reject(new DOMException("The operation timed out", "TimeoutError")),
    error: "timeout",
  },
  {
    what: "an abort",
    fails: () => Promise.reject(new DOMException("Aborted", "AbortError")),
    error: "timeout",
  },
  {
    what: "a refused connection",
    fails: () =>
      Promise.reject(
        Object.assign(new TypeError("fetch failed"), {
          cause: new Error("connect ECONNREFUSED 127.0.0.1:5678"),
        }),
      ),
    error: "network error",
  },
])("$what reads as $error", async ({ fails, error }) => {
  const { t, root } = await board();
  fetchMock.mockImplementation(fails);

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  const rows = await failures(t);
  expect(rows).toEqual([
    expect.objectContaining({ workflow: "Run reminders now", message: error }),
  ]);
  expect(JSON.stringify(rows)).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/);
});

test("a 204 answer is a success, and leaves no failure", async () => {
  const { t, root } = await board();
  fetchMock.mockImplementation(answer(204));

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await failures(t)).toEqual([]);
});

// Nothing is sent while any one of the four settings is missing, and that is a failure the admin
// can see, not a button that does nothing.
test.each(SETTING_NAMES)("nothing is sent while %s is missing, and that is a failure", async (name) => {
  const { t, root } = await board();
  configure({ [name]: undefined });

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await failures(t)).toEqual([
    expect.objectContaining({
      workflow: "Run reminders now",
      executionId: trigger,
      message: "not configured",
    }),
  ]);
});

test.each([
  { what: "too short", secret: "ab".repeat(31) },
  { what: "not lowercase hex", secret: "AB".repeat(32) },
])("a secret that is $what is no key, and nothing is sent", async ({ secret }) => {
  const { t, root } = await board();
  configure({ LENDLOOP_TO_N8N_SECRET: secret });

  await root.as.mutation(api.automationAdmin.runReminders, {});
  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await failures(t)).toEqual([
    expect.objectContaining({ message: "not configured" }),
  ]);
});

test("triggerReminders sends the time it is given, as it is given", async () => {
  const { t } = await board();

  await t.action(internal.automation.triggerReminders, {
    requestedAt: 1_786_000_000_000,
  });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0][1].body)).toBe('{"requestedAt":1786000000000}');
  expect(await failures(t)).toEqual([]);
});
