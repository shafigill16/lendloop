import { expect, test } from "vitest";
import type { Doc, Id } from "../_generated/dataModel";
import { LOAN_EVENT_TYPES, type LoanEventType } from "./constants";
import { timelineEntries, type TimelineEntry } from "./timeline";

// The timeline is a function of the rows it is given, so these tests use plain data and no database.

const ADA = "user-ada" as Id<"users">;
const BOB = "user-bob" as Id<"users">;
const NAMES: Record<Id<"users">, string> = { [ADA]: "Ada", [BOB]: "Bob" };

// An outbox row as plain data. Unless a test says otherwise it is a request email to Ada that is
// still waiting for its first try.
function aRow(fields: Partial<Doc<"outbox">> = {}): Doc<"outbox"> {
  return {
    _id: "row" as Id<"outbox">,
    _creationTime: 1_000,
    eventId: "event",
    type: "requested",
    loanId: "loan" as Id<"loans">,
    recipientId: ADA,
    status: "pending",
    attempts: 0,
    ...fields,
  };
}

// How n8n reported the row's email. The key is written out, since it is what the record is found
// by.
function resultFor(
  row: Doc<"outbox">,
  outcome: "sent" | "failed",
  error?: string,
): Doc<"automationEvents"> {
  return {
    _id: `result-${row._id}` as Id<"automationEvents">,
    _creationTime: row._creationTime + 5,
    key: `notification:${row.eventId}`,
    kind: "notification",
    outboxId: row._id,
    recipientId: row.recipientId,
    outcome,
    error,
  };
}

function aReminder(
  fields: Partial<Doc<"automationEvents">> = {},
): Doc<"automationEvents"> {
  return {
    _id: "reminder" as Id<"automationEvents">,
    _creationTime: 2_000,
    key: "overdue:loan:2026-12-10",
    kind: "reminder",
    loanId: "loan" as Id<"loans">,
    recipientId: BOB,
    outcome: "sent",
    ...fields,
  };
}

const entries = (
  rows: Doc<"outbox">[],
  events: Doc<"automationEvents">[] = [],
) => timelineEntries(rows, events, NAMES);
const texts = (list: TimelineEntry[]) => list.map((entry) => entry.text);

// ---- one line for each state ------------------------------------------------------------

type Line = {
  what: string;
  row: Partial<Doc<"outbox">>;
  // How n8n reported the email, when it has.
  result?: "sent" | "failed";
  tone: TimelineEntry["tone"];
  text: string;
};

const LINES: Line[] = [
  {
    what: "a row waiting for its first try",
    row: {},
    tone: "waiting",
    text: "Request email to Ada queued",
  },
  {
    what: "a row that has failed once",
    row: { attempts: 1, lastError: "HTTP 503" },
    tone: "waiting",
    text: "Couldn't reach the automation, trying again (1 of 5)",
  },
  {
    what: "a row that has failed four times",
    row: { attempts: 4, lastError: "timeout" },
    tone: "waiting",
    text: "Couldn't reach the automation, trying again (4 of 5)",
  },
  {
    what: "a delivered row with no result yet",
    row: { status: "delivered", attempts: 1 },
    tone: "waiting",
    text: "Request email to Ada handed to the automation",
  },
  {
    what: "a delivered row whose email was sent",
    row: { status: "delivered", attempts: 1 },
    result: "sent",
    tone: "done",
    text: "Request email sent to Ada",
  },
  {
    what: "a delivered row whose email could not be sent",
    row: { status: "delivered", attempts: 1 },
    result: "failed",
    tone: "problem",
    text: "Request email to Ada couldn't be sent",
  },
  {
    what: "a row that failed every try",
    row: { status: "failed", attempts: 5, lastError: "HTTP 503" },
    tone: "problem",
    text: "Request email to Ada failed after 5 tries",
  },
  {
    what: "a held row",
    row: { status: "paused" },
    tone: "muted",
    text: "Request email to Ada on hold while notifications are paused",
  },
  {
    what: "a row skipped for a demo account",
    row: { status: "skipped", skipReason: "seed_user" },
    tone: "muted",
    text: "Not emailed: Ada is a demo account",
  },
  {
    what: "a row skipped for want of an address",
    row: { status: "skipped", skipReason: "no_email" },
    tone: "muted",
    text: "Not emailed: no address on file",
  },
  {
    what: "a row turned away by the day's limit",
    row: { status: "skipped", skipReason: "daily_limit" },
    tone: "muted",
    text: "Not emailed: today's email limit was reached",
  },
];

test.each(LINES)("$what reads as: $text", ({ row, result, tone, text }) => {
  const made = aRow(row);

  const [entry, ...rest] = entries(
    [made],
    result === undefined ? [] : [resultFor(made, result)],
  );

  expect(rest).toEqual([]);
  expect(entry).toMatchObject({ tone, text });
});

test("a reminder that was sent, and one that was not", () => {
  expect(entries([], [aReminder({ outcome: "sent" })])).toEqual([
    expect.objectContaining({
      tone: "done",
      text: "Overdue reminder sent to Bob",
    }),
  ]);
  expect(
    entries([], [aReminder({ outcome: "failed", error: "Resend said no" })]),
  ).toEqual([
    expect.objectContaining({
      tone: "problem",
      text: "Overdue reminder to Bob couldn't be sent",
    }),
  ]);
});

// ---- the name of the email --------------------------------------------------------------

// Written out, so the test does not lean on the table it checks.
const LABELS: Record<LoanEventType, string> = {
  requested: "Request email",
  approved: "Approval email",
  declined: "Decline email",
  cancelled: "Cancellation email",
  called_off: "Call-off email",
  returned: "Return receipt",
  listing_removed: "Listing-removed email",
  listing_taken_down: "Takedown email",
};

// Built from the list of event types, so a ninth type fails here until it is given a name.
test.each(LOAN_EVENT_TYPES)("a %s email is named in its line", (type) => {
  const label = LABELS[type];
  const row = aRow({ type });

  expect(texts(entries([row]))).toEqual([`${label} to Ada queued`]);
  expect(texts(entries([{ ...row, status: "delivered", attempts: 1 }]))).toEqual([
    `${label} to Ada handed to the automation`,
  ]);
  expect(
    texts(
      entries(
        [{ ...row, status: "delivered", attempts: 1 }],
        [resultFor(row, "sent")],
      ),
    ),
  ).toEqual([`${label} sent to Ada`]);
});

test("the person is the one the email was for", () => {
  expect(
    texts(entries([aRow({ type: "approved", recipientId: BOB })])),
  ).toEqual(["Approval email to Bob queued"]);
});

test("a person who cannot be found is called Neighbour", () => {
  const stranger = "user-gone" as Id<"users">;

  expect(texts(entries([aRow({ recipientId: stranger })]))).toEqual([
    "Request email to Neighbour queued",
  ]);
  expect(
    texts(
      entries(
        [],
        [aReminder({ recipientId: stranger }), aReminder({ _id: "r2" as Id<"automationEvents">, recipientId: undefined, _creationTime: 3_000 })],
      ),
    ),
  ).toEqual([
    "Overdue reminder sent to Neighbour",
    "Overdue reminder sent to Neighbour",
  ]);
});

// ---- what decides a line ----------------------------------------------------------------

// A row that is waiting again is still being tried, and a result on file for it is from an earlier
// try (sending an email again deletes a failure, but a report that it was sent stays, and a report
// can arrive late). It says nothing about the new try, so it is not read until the row has been
// delivered.
test.each(["sent", "failed"] as const)(
  "a row that is waiting again does not show the earlier result: %s",
  (result) => {
    const row = aRow({ attempts: 0 });
    expect(texts(entries([row], [resultFor(row, result)]))).toEqual([
      "Request email to Ada queued",
    ]);

    const trying = aRow({ attempts: 2, lastError: "HTTP 500" });
    expect(texts(entries([trying], [resultFor(trying, result)]))).toEqual([
      "Couldn't reach the automation, trying again (2 of 5)",
    ]);
  },
);

test.each([
  {
    what: "failed",
    row: { status: "failed", attempts: 5 },
    text: "Request email to Ada failed after 5 tries",
  },
  {
    what: "held",
    row: { status: "paused" },
    text: "Request email to Ada on hold while notifications are paused",
  },
  {
    what: "skipped",
    row: { status: "skipped", skipReason: "no_email" },
    text: "Not emailed: no address on file",
  },
] as const)(
  "a row that is $what shows that, whatever result is on record",
  ({ row, text }) => {
    const made = aRow(row);
    expect(texts(entries([made], [resultFor(made, "sent")]))).toEqual([text]);
  },
);

test("a result is matched to its row by the event, not by another row's record", () => {
  const first = aRow({
    _id: "first" as Id<"outbox">,
    eventId: "event-1",
    status: "delivered",
    attempts: 1,
    _creationTime: 1_000,
  });
  const second = aRow({
    _id: "second" as Id<"outbox">,
    eventId: "event-2",
    type: "approved",
    recipientId: BOB,
    status: "delivered",
    attempts: 1,
    _creationTime: 2_000,
  });

  expect(texts(entries([first, second], [resultFor(second, "failed")]))).toEqual([
    "Approval email to Bob couldn't be sent",
    "Request email to Ada handed to the automation",
  ]);
});

// ---- the list ---------------------------------------------------------------------------

test("there is one entry for each row and each reminder, and none for a result", () => {
  const first = aRow({
    _id: "first" as Id<"outbox">,
    eventId: "event-1",
    status: "delivered",
    attempts: 1,
  });
  const second = aRow({
    _id: "second" as Id<"outbox">,
    eventId: "event-2",
    _creationTime: 3_000,
  });
  const reminders = [
    aReminder({ _id: "r1" as Id<"automationEvents">, key: "overdue:loan:2026-12-09" }),
    aReminder({ _id: "r2" as Id<"automationEvents">, key: "overdue:loan:2026-12-10" }),
  ];

  const list = entries([first, second], [resultFor(first, "sent"), ...reminders]);

  expect(list).toHaveLength(4);
  // Each has a key of its own, for a list on a screen to hang on to.
  expect(new Set(list.map((entry) => entry.key)).size).toBe(4);
});

test("nothing at all gives no entries", () => {
  expect(entries([])).toEqual([]);
});

test("entries are newest first, whatever order they come in", () => {
  const request = aRow({
    _id: "request" as Id<"outbox">,
    eventId: "event-1",
    _creationTime: 1_000,
    status: "delivered",
    attempts: 1,
  });
  const approval = aRow({
    _id: "approval" as Id<"outbox">,
    eventId: "event-2",
    type: "approved",
    recipientId: BOB,
    _creationTime: 3_000,
  });
  const reminder = aReminder({ _creationTime: 2_000 });
  const result = resultFor(request, "sent");

  const expected = [
    "Approval email to Bob queued",
    "Overdue reminder sent to Bob",
    "Request email sent to Ada",
  ];
  expect(texts(entries([request, approval], [result, reminder]))).toEqual(expected);
  expect(texts(entries([approval, request], [reminder, result]))).toEqual(expected);
  // An email whose result is in is dated by the result (1_005), a reminder by its result too, and
  // a row with no result by when it was queued.
  expect(entries([request, approval], [result, reminder]).map((entry) => entry.at)).toEqual([
    3_000, 2_000, 1_005,
  ]);
});

// ---- when an email is dated -------------------------------------------------------------

test("a sent email is dated by when n8n reported it, not by when it was queued", () => {
  const row = aRow({ status: "delivered", attempts: 1, _creationTime: 1_000 });
  const result = { ...resultFor(row, "sent"), _creationTime: 90_000 };

  expect(entries([row], [result]).map((entry) => entry.at)).toEqual([90_000]);
});

test("an email that could not be sent is dated by its result too", () => {
  const row = aRow({ status: "delivered", attempts: 1, _creationTime: 1_000 });
  const result = { ...resultFor(row, "failed"), _creationTime: 70_000 };

  const [entry] = entries([row], [result]);
  expect(entry.tone).toBe("problem");
  expect(entry.at).toBe(70_000);
});

test("with no result yet an email is dated by when it was queued", () => {
  const row = aRow({ status: "delivered", attempts: 1, _creationTime: 1_000 });

  expect(entries([row]).map((entry) => entry.at)).toEqual([1_000]);
});

test("a row that is waiting again keeps its queue time, whatever an earlier try reported", () => {
  const row = aRow({ status: "pending", attempts: 1, _creationTime: 1_000 });
  const stale = { ...resultFor(row, "sent"), _creationTime: 90_000 };

  expect(entries([row], [stale]).map((entry) => entry.at)).toEqual([1_000]);
});

// ---- nothing private --------------------------------------------------------------------

// The lines say who an email is for by first name only: whatever the rows, results and errors
// hold, no address and no surname reaches them.
test("no line holds an address, a surname or an error from n8n", () => {
  const states: Array<Partial<Doc<"outbox">>> = [
    {},
    { attempts: 2, lastError: "HTTP 503 for ada@lendloop.test" },
    { status: "delivered", attempts: 1 },
    { status: "failed", attempts: 5, lastError: "mail to ada@lendloop.test bounced" },
    { status: "paused" },
    { status: "skipped", skipReason: "seed_user" },
    { status: "skipped", skipReason: "no_email" },
    { status: "skipped", skipReason: "daily_limit" },
  ];
  const rows = LOAN_EVENT_TYPES.flatMap((type) =>
    states.map((state, index) =>
      aRow({
        _id: `${type}-${index}` as Id<"outbox">,
        eventId: `${type}-${index}`,
        type,
        ...state,
      }),
    ),
  );
  const results = rows
    .filter((row) => row.status === "delivered")
    .flatMap((row) => [
      { ...resultFor(row, "failed", "Resend refused ada@lendloop.test") },
    ]);
  const reminders = [
    aReminder({ outcome: "failed", error: "bounced: bob@lendloop.test" }),
  ];

  const all = entries(rows, [...results, ...reminders]);

  expect(all).toHaveLength(rows.length + reminders.length);
  for (const { text } of all) {
    expect(text).not.toContain("@");
    expect(text).not.toMatch(/lendloop\.test|Lovelace|Stone|Resend|bounced|HTTP/);
  }
  expect(JSON.stringify(all)).not.toMatch(/user-ada|user-bob/);
});
