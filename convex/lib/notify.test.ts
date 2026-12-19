import { expect, test } from "vitest";
import type { Doc, Id } from "../_generated/dataModel";
import { initTest } from "../test.setup";
import { signUp, type Tester } from "../test.helpers";
import { LOAN_EVENT_TYPES, type LoanEventType } from "./constants";
import { emitLoanEvent, emitToolEvent } from "./events";
import {
  EMAIL_DAILY_CAP,
  MAX_ATTEMPTS,
  REQUEST_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  buildNotification,
  countEmail,
  emailsSentOn,
  isSeedAddress,
  notificationsPaused,
  settingUrl,
  templateFor,
  type NotificationPayload,
  type NotificationTemplate,
} from "./notify";

const APP_URL = "http://localhost:3000";

// Real-looking addresses. The seed ones end in @example.com and are never emailed, so the people
// in these tests who are meant to get mail use another domain.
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

// ---- the limits -------------------------------------------------------------------------

test("the delivery limits are the agreed ones", () => {
  expect(EMAIL_DAILY_CAP).toBe(80);
  expect(MAX_ATTEMPTS).toBe(5);
  expect(RETRY_DELAYS_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000]);
  expect(REQUEST_TIMEOUT_MS).toBe(10_000);
  // A wait after every failed attempt but the last, which is the one that gives up.
  expect(RETRY_DELAYS_MS).toHaveLength(MAX_ATTEMPTS - 1);
});

// ---- isSeedAddress ----------------------------------------------------------------------

test.each([
  { what: "no address", email: undefined },
  { what: "an empty address", email: "" },
  { what: "an @example.com address", email: "a@example.com" },
  { what: "an @example.com address in capitals", email: "A@EXAMPLE.COM" },
  { what: "an @example.com address with spaces around it", email: " a@example.com " },
])("isSeedAddress is true for $what", ({ email }) => {
  expect(isSeedAddress(email)).toBe(true);
});

test.each([
  { what: "a domain that only starts with example.com", email: "a@example.com.pk" },
  { what: "an ordinary address on another domain", email: "a@example.org" },
  { what: "example.com in the name part", email: "example.com@lendloop.test" },
])("isSeedAddress is false for $what", ({ email }) => {
  expect(isSeedAddress(email)).toBe(false);
});

// ---- templateFor ------------------------------------------------------------------------

// What each event is sent as, written out so the test does not lean on the code it checks. A
// cancellation has two readings: this is the one for a request that was never decided.
const TEMPLATES: Record<LoanEventType, NotificationTemplate> = {
  requested: "loan_requested",
  approved: "loan_approved",
  declined: "loan_declined",
  cancelled: "request_cancelled",
  called_off: "booking_called_off",
  returned: "loan_returned",
  listing_removed: "request_closed_listing_removed",
  listing_taken_down: "listing_taken_down",
};

// A loan row as plain data, for the tests that need no database.
function aLoan(fields: Partial<Doc<"loans">> = {}): Doc<"loans"> {
  return {
    _id: "loan" as Id<"loans">,
    _creationTime: 0,
    toolId: "tool" as Id<"tools">,
    ownerId: "owner" as Id<"users">,
    borrowerId: "borrower" as Id<"users">,
    startDate: "2026-12-11",
    endDate: "2026-12-12",
    status: "requested",
    ...fields,
  };
}

test("templateFor names an email for every event type", () => {
  // Built from the list of event types, so a ninth type fails here until it is decided.
  const actual = Object.fromEntries(
    LOAN_EVENT_TYPES.map((type) => [type, templateFor(type, null)]),
  );
  expect(actual).toEqual(TEMPLATES);

  // The loan changes the answer for a cancellation and for nothing else.
  for (const type of LOAN_EVENT_TYPES) {
    if (type === "cancelled") continue;
    expect(templateFor(type, aLoan({ decidedAt: 1 })), type).toBe(TEMPLATES[type]);
  }
});

test("templateFor reads a cancellation as a booking once the owner had said yes, and as a request before", () => {
  expect(templateFor("cancelled", aLoan())).toBe("request_cancelled");
  expect(templateFor("cancelled", aLoan({ decidedAt: 1_800_000_000_000 }))).toBe(
    "booking_cancelled",
  );
  // A loan that cannot be found was never decided, as far as anyone can tell.
  expect(templateFor("cancelled", null)).toBe("request_cancelled");
});

// ---- buildNotification ------------------------------------------------------------------

// An owner, a borrower, the owner's drill and one request for it between them. `borrower` is who
// signs up as the borrower, for the tests that need that person to be different.
async function oneLoan(borrower: Parameters<typeof signUp>[1] = BOB) {
  const t = initTest();
  const owner = await signUp(t, ADA);
  const other = await signUp(t, borrower);
  const { toolId, loan } = await t.run(async (ctx) => {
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
      borrowerId: other.userId,
      startDate: "2026-12-11",
      endDate: "2026-12-12",
      status: "requested",
    });
    const loan = await ctx.db.get(loanId);
    if (loan === null) throw new Error("the loan was just inserted");
    return { toolId, loan };
  });
  return { t, owner, borrower: other, toolId, loan };
}

// Queues an event the way the app does, and reads the row back.
async function queue(t: Tester, type: LoanEventType, loan: Doc<"loans">) {
  return await t.run(async (ctx) => {
    const id = await emitLoanEvent(ctx, type, loan);
    const row = await ctx.db.get(id);
    if (row === null) throw new Error("the row was just inserted");
    return row;
  });
}

const build = (t: Tester, row: Doc<"outbox">, appUrl = APP_URL) =>
  t.run((ctx) => buildNotification(ctx, row, appUrl));

// The payload of a result that is expected to have one.
function payloadOf(
  result: Awaited<ReturnType<typeof buildNotification>>,
): NotificationPayload {
  if (!("payload" in result)) {
    throw new Error(`expected a payload, but it was skipped: ${result.skip}`);
  }
  return result.payload;
}

// Who hears each event that is about a loan, written out in full: the owner is told of a request
// and of the borrower cancelling, the borrower of everything else.
const OWNER_HEARS: LoanEventType[] = ["requested", "cancelled"];

test.each(LOAN_EVENT_TYPES.filter((type) => type !== "listing_taken_down"))(
  "buildNotification for %s goes to the right person, names the other one and links to the loan",
  async (type) => {
    const { t, loan } = await oneLoan();
    const row = await queue(t, type, loan);

    const payload = payloadOf(await build(t, row));

    const [to, other] = OWNER_HEARS.includes(type)
      ? [ADA, BOB]
      : [BOB, ADA];
    expect(payload.recipient).toEqual({
      firstName: to.givenName,
      email: to.email,
    });
    expect(payload.otherFirstName).toBe(other.givenName);
    expect(payload.template).toBe(TEMPLATES[type]);
    expect(payload.link).toBe(`${APP_URL}/loans/${loan._id}`);
  },
);

test("buildNotification for an approved loan carries what the email needs and nothing more", async () => {
  const { t, owner, borrower, loan } = await oneLoan();
  const row = await queue(t, "approved", loan);

  const payload = payloadOf(await build(t, row));

  // Exactly these keys. There is no reason: only a takedown has one.
  expect(Object.keys(payload).sort()).toEqual([
    "endDate",
    "eventId",
    "idempotencyKey",
    "link",
    "otherFirstName",
    "recipient",
    "startDate",
    "template",
    "toolName",
  ]);
  expect(Object.keys(payload.recipient).sort()).toEqual(["email", "firstName"]);
  expect(payload).toEqual({
    eventId: row.eventId,
    idempotencyKey: row.eventId,
    template: "loan_approved",
    toolName: "Cordless drill",
    startDate: "2026-12-11",
    endDate: "2026-12-12",
    recipient: { firstName: "Bob", email: "bob@lendloop.test" },
    otherFirstName: "Ada",
    link: `${APP_URL}/loans/${loan._id}`,
  });

  // About the other person it says a first name and nothing else: no email, no surname, and no id
  // or sign-in identifier of anyone.
  const text = JSON.stringify(payload);
  const members = await t.run((ctx) => ctx.db.query("users").collect());
  expect(members).toHaveLength(2);
  const hidden = [
    ADA.email,
    "Lovelace",
    "Stone",
    owner.userId,
    borrower.userId,
    ...members.map((member) => member.tokenIdentifier),
  ];
  for (const secret of hidden) {
    expect(text).not.toContain(secret);
  }
});

test.each(["bob@example.com", "Bob@EXAMPLE.COM"])(
  "buildNotification skips a recipient on the seed address %s",
  async (email) => {
    const { t, borrower, loan } = await oneLoan();
    // users.store keeps addresses in lower case, so a capital one is put straight into the row.
    await t.run((ctx) => ctx.db.patch(borrower.userId, { email }));
    const row = await queue(t, "approved", loan);

    expect(await build(t, row)).toEqual({ skip: "seed_user" });
  },
);

test("buildNotification skips a recipient who has no email", async () => {
  const { t, loan } = await oneLoan({
    subject: "user_bob",
    name: "Bob Stone",
    givenName: "Bob",
  });
  const row = await queue(t, "approved", loan);

  expect(await build(t, row)).toEqual({ skip: "no_email" });
});

test("buildNotification skips a recipient whose row is gone, since there is nobody to write to", async () => {
  const { t, borrower, loan } = await oneLoan();
  const row = await queue(t, "approved", loan);
  await t.run((ctx) => ctx.db.delete(borrower.userId));

  expect(await build(t, row)).toEqual({ skip: "no_email" });
});

test("buildNotification for a takedown carries the reason and links to the owner's listings", async () => {
  const { t, owner, toolId } = await oneLoan();
  const row = await t.run(async (ctx) => {
    await ctx.db.patch(toolId, {
      removedAt: Date.now(),
      removedBy: owner.userId,
      removedReason: "Not a tool, a pet snake",
    });
    const tool = await ctx.db.get(toolId);
    if (tool === null) throw new Error("the tool is there");
    const id = await emitToolEvent(ctx, "listing_taken_down", tool);
    const queued = await ctx.db.get(id);
    if (queued === null) throw new Error("the row was just inserted");
    return queued;
  });

  const payload = payloadOf(await build(t, row));

  // No loan, so no dates and no other person.
  expect(Object.keys(payload).sort()).toEqual([
    "eventId",
    "idempotencyKey",
    "link",
    "reason",
    "recipient",
    "template",
    "toolName",
  ]);
  expect(payload).toEqual({
    eventId: row.eventId,
    idempotencyKey: row.eventId,
    template: "listing_taken_down",
    toolName: "Cordless drill",
    reason: "Not a tool, a pet snake",
    recipient: { firstName: "Ada", email: "ada@lendloop.test" },
    link: `${APP_URL}/me/listings`,
  });
});

test("buildNotification keeps the removal reason to the owner's takedown notice", async () => {
  const { t, owner, toolId, loan } = await oneLoan();
  await t.run((ctx) =>
    ctx.db.patch(toolId, {
      removedAt: Date.now(),
      removedBy: owner.userId,
      removedReason: "Not a tool, a pet snake",
    }),
  );
  // The borrower whose request was cancelled by the takedown hears that the listing is gone, and
  // not why.
  const row = await queue(t, "listing_removed", loan);

  const payload = payloadOf(await build(t, row));

  expect(payload.template).toBe("request_closed_listing_removed");
  expect(payload).not.toHaveProperty("reason");
  expect(JSON.stringify(payload)).not.toContain("pet snake");
});

test("buildNotification reads the tool through the loan for a row queued before rows carried a tool", async () => {
  const { t, borrower, loan } = await oneLoan();
  // The shape of the rows already in the local database: no toolId.
  const row = await t.run(async (ctx) => {
    const id = await ctx.db.insert("outbox", {
      eventId: "an-event-from-before",
      type: "approved",
      loanId: loan._id,
      recipientId: borrower.userId,
      status: "pending",
      attempts: 0,
    });
    const queued = await ctx.db.get(id);
    if (queued === null) throw new Error("the row was just inserted");
    return queued;
  });
  expect(row).not.toHaveProperty("toolId");

  const payload = payloadOf(await build(t, row));

  expect(payload).toMatchObject({
    eventId: "an-event-from-before",
    template: "loan_approved",
    toolName: "Cordless drill",
    link: `${APP_URL}/loans/${loan._id}`,
  });
});

test("buildNotification reads a cancellation as a booking once the owner had said yes", async () => {
  const { t, loan } = await oneLoan();
  const row = await queue(t, "cancelled", loan);

  expect(payloadOf(await build(t, row)).template).toBe("request_cancelled");

  // The owner approved it before the borrower cancelled.
  await t.run((ctx) => ctx.db.patch(loan._id, { decidedAt: Date.now() }));

  expect(payloadOf(await build(t, row)).template).toBe("booking_cancelled");
});

test("the idempotency key is the event id until an admin retries, and a new one after each retry", async () => {
  const { t, loan } = await oneLoan();
  const row = await queue(t, "approved", loan);
  const afterRetries = async (retries: number | undefined) =>
    payloadOf(await build(t, { ...row, retries }));

  expect((await afterRetries(undefined)).idempotencyKey).toBe(row.eventId);
  expect((await afterRetries(0)).idempotencyKey).toBe(row.eventId);
  expect((await afterRetries(1)).idempotencyKey).toBe(`${row.eventId}:retry-1`);
  expect((await afterRetries(2)).idempotencyKey).toBe(`${row.eventId}:retry-2`);
  // The event is the same one throughout. Only the key changes.
  expect((await afterRetries(2)).eventId).toBe(row.eventId);
});

test("the link has one slash before its path, whether or not the app address ends in one", async () => {
  const { t, loan } = await oneLoan();
  const row = await queue(t, "approved", loan);

  expect(payloadOf(await build(t, row, "http://localhost:3000/")).link).toBe(
    `http://localhost:3000/loans/${loan._id}`,
  );
});

test("buildNotification still builds a payload when the tool or the other person's row is gone", async () => {
  const { t, owner, toolId, loan } = await oneLoan();
  const row = await queue(t, "approved", loan);
  await t.run(async (ctx) => {
    await ctx.db.delete(toolId);
    await ctx.db.delete(owner.userId);
  });

  // The same words the app's own pages use for a listing and a person who cannot be found.
  expect(payloadOf(await build(t, row))).toMatchObject({
    toolName: "Removed listing",
    otherFirstName: "Neighbour",
    recipient: { firstName: "Bob" },
  });
});

test("buildNotification links a loan event that has lost its loan id to the owner's listings rather than to nothing", async () => {
  const { t, borrower, toolId } = await oneLoan();
  const row = await t.run(async (ctx) => {
    const id = await ctx.db.insert("outbox", {
      eventId: "an-event-without-a-loan",
      type: "approved",
      toolId,
      recipientId: borrower.userId,
      status: "pending",
      attempts: 0,
    });
    const queued = await ctx.db.get(id);
    if (queued === null) throw new Error("the row was just inserted");
    return queued;
  });

  const payload = payloadOf(await build(t, row));

  expect(payload.link).toBe(`${APP_URL}/me/listings`);
  expect(payload).toMatchObject({ toolName: "Cordless drill" });
  expect(payload).not.toHaveProperty("startDate");
  expect(payload).not.toHaveProperty("otherFirstName");
});

// ---- the day's count --------------------------------------------------------------------

test("countEmail adds to one row for the day, and emailsSentOn reads it", async () => {
  const t = initTest();
  const days = () => t.run((ctx) => ctx.db.query("emailDays").collect());

  expect(await t.run((ctx) => emailsSentOn(ctx, "2026-12-10"))).toBe(0);

  await t.run(async (ctx) => {
    await countEmail(ctx, "2026-12-10");
    await countEmail(ctx, "2026-12-10");
  });

  expect(await t.run((ctx) => emailsSentOn(ctx, "2026-12-10"))).toBe(2);
  // Another day starts from nothing.
  expect(await t.run((ctx) => emailsSentOn(ctx, "2026-12-11"))).toBe(0);
  expect(await days()).toMatchObject([{ day: "2026-12-10", count: 2 }]);

  // And a count on that day is a row of its own, not a change to the first.
  await t.run((ctx) => countEmail(ctx, "2026-12-11"));
  expect(await t.run((ctx) => emailsSentOn(ctx, "2026-12-10"))).toBe(2);
  expect(await t.run((ctx) => emailsSentOn(ctx, "2026-12-11"))).toBe(1);
  expect(await days()).toHaveLength(2);
});

// ---- the addresses in the settings ------------------------------------------------------

// Every place that reads the address of n8n or of this app reads it through `settingUrl`, so they all
// get the same value: no spaces or newline from pasting it, no slash at the end, and only an
// address that starts with http:// or https://.
test.each([
  { given: "http://localhost:3000", used: "http://localhost:3000" },
  { given: "https://lendloop.test/app", used: "https://lendloop.test/app" },
  { given: "http://localhost:3000/", used: "http://localhost:3000" },
  { given: "http://localhost:3000///", used: "http://localhost:3000" },
  { given: "  http://localhost:3000 \n", used: "http://localhost:3000" },
  { given: "\thttps://lendloop.test/app/\r\n", used: "https://lendloop.test/app" },
  // Not an address that can be written to, so the setting counts as not set.
  { given: undefined, used: undefined },
  { given: "", used: undefined },
  { given: "   \n", used: undefined },
  { given: "localhost:3000", used: undefined },
  { given: "//localhost:3000", used: undefined },
  { given: "ftp://localhost/webhook", used: undefined },
  { given: "http://", used: undefined },
  { given: "https:///", used: undefined },
  { given: "see the dashboard", used: undefined },
])("the setting $given is used as $used", ({ given, used }) => {
  expect(settingUrl(given)).toBe(used);
});

// ---- the pause switch -------------------------------------------------------------------

test("notificationsPaused is false until a row says otherwise", async () => {
  const t = initTest();

  expect(await t.run((ctx) => notificationsPaused(ctx))).toBe(false);

  const id = await t.run((ctx) =>
    ctx.db.insert("automationSettings", { notificationsPaused: true }),
  );
  expect(await t.run((ctx) => notificationsPaused(ctx))).toBe(true);

  await t.run((ctx) => ctx.db.patch(id, { notificationsPaused: false }));
  expect(await t.run((ctx) => notificationsPaused(ctx))).toBe(false);
});

// ---- the tables -------------------------------------------------------------------------

// The time n8n first reported on an email is a field that rows from before it existed do not have,
// so a row without it has to be as good as one with it.
test("an outbox row takes the time n8n reported on it, and a row without one is as valid", async () => {
  const { t, loan } = await oneLoan();
  const row = await queue(t, "approved", loan);
  expect(row).not.toHaveProperty("reportedAt");

  await t.run((ctx) => ctx.db.patch(row._id, { reportedAt: 1_786_000_000_000 }));
  expect((await t.run((ctx) => ctx.db.get(row._id)))?.reportedAt).toBe(1_786_000_000_000);

  await t.run((ctx) => ctx.db.patch(row._id, { reportedAt: undefined }));
  expect(await t.run((ctx) => ctx.db.get(row._id))).not.toHaveProperty("reportedAt");
});

test("the automation tables take the rows the delivery code will write, and are read through their indexes", async () => {
  const { t, owner, loan } = await oneLoan();
  const row = await queue(t, "approved", loan);

  await t.run(async (ctx) => {
    await ctx.db.insert("automationEvents", {
      key: "key-1",
      kind: "notification",
      loanId: loan._id,
      outboxId: row._id,
      recipientId: owner.userId,
      outcome: "failed",
      error: "HTTP 500",
    });
    // A reminder is about no outbox row, and may be about no loan or person.
    await ctx.db.insert("automationEvents", {
      key: "key-2",
      kind: "reminder",
      outcome: "sent",
    });
    await ctx.db.insert("automationFailures", {
      executionId: "execution-1",
      workflow: "a workflow",
      node: "a node",
      message: "a message",
    });
    await ctx.db.insert("automationFailures", {
      executionId: "execution-2",
      workflow: "a workflow",
      message: "a message",
    });
  });

  const keyed = await t.run((ctx) =>
    ctx.db
      .query("automationEvents")
      .withIndex("by_key", (q) => q.eq("key", "key-1"))
      .collect(),
  );
  expect(keyed).toMatchObject([{ kind: "notification", outcome: "failed" }]);
  const ofLoan = await t.run((ctx) =>
    ctx.db
      .query("automationEvents")
      .withIndex("by_loan", (q) => q.eq("loanId", loan._id))
      .collect(),
  );
  expect(ofLoan.map((event) => event.key)).toEqual(["key-1"]);
  const reminders = await t.run((ctx) =>
    ctx.db
      .query("automationEvents")
      .withIndex("by_kind", (q) => q.eq("kind", "reminder"))
      .collect(),
  );
  expect(reminders.map((event) => event.key)).toEqual(["key-2"]);
  const failed = await t.run((ctx) =>
    ctx.db
      .query("automationFailures")
      .withIndex("by_execution", (q) => q.eq("executionId", "execution-2"))
      .collect(),
  );
  expect(failed).toMatchObject([{ workflow: "a workflow" }]);
});
