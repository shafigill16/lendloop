import type { WithoutSystemFields } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { DueReminders, Outcome } from "./automation";
import { EMAIL_DAILY_CAP, emailsSentOn } from "./lib/notify";
import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  signedHeaders,
} from "./lib/signing";
import { initTest } from "./test.setup";
import type { Tester } from "./test.helpers";

// The three addresses n8n calls back on. Every request goes through the router, the way n8n's does.

// Every test starts at noon UTC on 10 December 2026, with the clock frozen, so "today" is
// 2026-12-10 and a signature cannot run out of time in the middle of a test.
const NOW = "2026-12-10T12:00:00Z";
const TODAY = "2026-12-10";
const YESTERDAY = "2026-12-09";

// "cd" and "ef" repeated 32 times: 64 lowercase hex digits, as a real secret has, but with next to
// no entropy, so a secret scanner does not take them for real keys. Keep any secret written into
// these tests that way too.
const SECRET = "cd".repeat(32);
const OTHER_SECRET = "ef".repeat(32);
// The secret for requests the other way, to n8n. A deployment has both, so both are set here, and
// these routes have to answer to the first alone.
const TO_N8N_SECRET = "ab".repeat(32);
const APP_URL = "http://localhost:3000";

const spyOnWarn = () => vi.spyOn(console, "warn").mockImplementation(() => {});
let warn: ReturnType<typeof spyOnWarn>;

// Only the two settings these endpoints read are set. The ones that switch the sending to n8n on
// are left alone, so nothing here queues a delivery.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv("N8N_TO_LENDLOOP_SECRET", SECRET);
  vi.stubEnv("LENDLOOP_TO_N8N_SECRET", TO_N8N_SECRET);
  vi.stubEnv("APP_URL", APP_URL);
  warn = spyOnWarn();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ---- making requests --------------------------------------------------------------------

type Route = { method: "GET" | "POST"; path: string };
const OVERDUE: Route = { method: "GET", path: "/automation/overdue" };
const RESULTS: Route = { method: "POST", path: "/automation/results" };
const FAILURES: Route = { method: "POST", path: "/automation/failures" };

// How a request is made. It is signed the way n8n signs it, unless a test says otherwise.
type Send = {
  // The body as text, so a test can send what is not JSON. A GET has none.
  body?: string;
  // Who signs: the usual secret, another one, or null for no signature at all.
  secret?: string | null;
  // How long before now the signature was made, in milliseconds. Negative is in the future.
  ageMs?: number;
  // What the signature is made over, when a test wants it to differ from what is sent.
  signed?: { path?: string; body?: string };
  // The two signature headers as they are sent, in place of the ones made from the above.
  headers?: Record<string, string>;
  // Sends the body as a stream, in pieces of this many bytes, which is how a body with no length
  // arrives. Without it the body goes in whole.
  pieceBytes?: number;
  // A Content-Length header to send, whatever the length of the body is.
  declaredLength?: number;
};

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// A body that arrives in pieces of `pieceBytes`, and that says how much of it was asked for and
// whether the reader gave up on it. A piece is only made when the reader asks for one (a high water
// mark of 0), so `asked` is what the request's reader really took.
function streamOf(bytes: Uint8Array, pieceBytes: number) {
  const state = { asked: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (state.asked >= bytes.length) return controller.close();
        const piece = bytes.slice(state.asked, state.asked + pieceBytes);
        state.asked += piece.length;
        controller.enqueue(piece);
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { body, state };
}

async function call(t: Tester, route: Route, send: Send = {}) {
  const { body = "", secret = SECRET, ageMs = 0, signed, headers } = send;
  const signature =
    headers ??
    (secret === null
      ? {}
      : await signedHeaders(
          secret,
          {
            method: route.method,
            path: signed?.path ?? route.path,
            body: signed?.body ?? body,
          },
          Date.now() - ageMs,
        ));
  const streamed =
    send.pieceBytes === undefined
      ? undefined
      : streamOf(new TextEncoder().encode(body), send.pieceBytes);
  const response = await t.fetch(route.path, {
    method: route.method,
    headers: {
      ...signature,
      ...(send.declaredLength === undefined
        ? {}
        : { "content-length": String(send.declaredLength) }),
    },
    body: route.method === "GET" ? undefined : (streamed?.body ?? body),
    // A body that is a stream has to say so.
    ...(streamed === undefined ? {} : { duplex: "half" }),
  } as RequestInit);
  const text = await response.text();
  return {
    status: response.status,
    type: response.headers.get("content-type") ?? "",
    cache: response.headers.get("cache-control"),
    text,
    body: parse(text),
    // How much of a streamed body was read, and whether the reader gave up on it.
    stream: streamed?.state,
  };
}

// ---- the data the requests are about ----------------------------------------------------

type Person = { firstName: string; surname: string; email?: string };

// Real-looking addresses: the seed ones end in @example.com and are never emailed.
const ADA: Person = {
  firstName: "Ada",
  surname: "Lovelace",
  email: "ada@lendloop.test",
};
const BOB: Person = {
  firstName: "Bob",
  surname: "Stone",
  email: "bob@lendloop.test",
};

function addUser(t: Tester, { firstName, surname, email }: Person) {
  return t.run((ctx) =>
    ctx.db.insert("users", {
      tokenIdentifier: `https://clerk.test|${firstName.toLowerCase()}`,
      name: `${firstName} ${surname}`,
      firstName,
      ...(email === undefined ? {} : { email }),
      role: "user",
      trustedLender: false,
    }),
  );
}

function addTool(t: Tester, ownerId: Id<"users">, name: string) {
  return t.run((ctx) =>
    ctx.db.insert("tools", {
      ownerId,
      name,
      category: "power-tools",
      condition: "good",
      description: "18V with two batteries.",
    }),
  );
}

// Ada lists a drill, and Bob is someone who can borrow it.
async function board() {
  const t = initTest();
  const ada = await addUser(t, ADA);
  const bob = await addUser(t, BOB);
  const toolId = await addTool(t, ada, "Cordless drill");
  return { t, ada, bob, toolId };
}

type LoanFields = Partial<WithoutSystemFields<Doc<"loans">>>;

// Loans are put straight into their table: a loan that is overdue is one the app would not let
// anyone ask for. Unless a test says otherwise, the loan is approved, not back, and ended
// yesterday.
function addLoan(
  t: Tester,
  who: Pick<Doc<"loans">, "toolId" | "ownerId" | "borrowerId">,
  fields: LoanFields = {},
) {
  return t.run((ctx) =>
    ctx.db.insert("loans", {
      startDate: "2026-12-05",
      endDate: YESTERDAY,
      status: "approved",
      ...who,
      ...fields,
    }),
  );
}

function addOutboxRow(
  t: Tester,
  fields: Pick<Doc<"outbox">, "eventId" | "type" | "recipientId"> &
    Partial<WithoutSystemFields<Doc<"outbox">>>,
) {
  return t.run((ctx) =>
    ctx.db.insert("outbox", { status: "delivered", attempts: 1, ...fields }),
  );
}

const events = (t: Tester) =>
  t.run((ctx) => ctx.db.query("automationEvents").collect());
const failures = (t: Tester) =>
  t.run((ctx) => ctx.db.query("automationFailures").collect());
const emailsOn = (t: Tester, day: string) =>
  t.run((ctx) => emailsSentOn(ctx, day));
const setEmailsSent = (t: Tester, day: string, count: number) =>
  t.run((ctx) => ctx.db.insert("emailDays", { day, count }));

// Everything these endpoints can write to. A refused request leaves all of it as it was.
async function written(t: Tester) {
  return {
    events: await events(t),
    failures: await failures(t),
    days: await t.run((ctx) => ctx.db.query("emailDays").collect()),
  };
}
const NOTHING = { events: [], failures: [], days: [] };

const reminders = (answer: { body: unknown }) =>
  (answer.body as DueReminders).reminders;
const listed = (answer: { body: unknown }) =>
  reminders(answer).map((reminder) => reminder.loanId);

// What n8n posts to say how a notification or a reminder went. An `extra` field of undefined
// leaves that field out, which is how a test sends a body with something missing.
const notificationResult = (
  eventId: string,
  outcome: Outcome,
  extra: Record<string, unknown> = {},
) => JSON.stringify({ kind: "notification", eventId, outcome, ...extra });
const reminderResult = (
  loanId: string,
  outcome: Outcome,
  extra: Record<string, unknown> = {},
) =>
  JSON.stringify({ kind: "reminder", loanId, date: TODAY, outcome, ...extra });
const failureReport = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    executionId: "231",
    workflow: "LendLoop notifications",
    node: "Send email",
    message: "The email service said no",
    ...extra,
  });

// ---- who may call -----------------------------------------------------------------------

// One request each route would act on if it were allowed to, so that a request that is let
// through would leave a mark.
const ROUTES: Record<
  "overdue" | "results" | "failures",
  { route: Route; body: (loanId: Id<"loans">) => string }
> = {
  overdue: { route: OVERDUE, body: () => "" },
  results: { route: RESULTS, body: (loanId) => reminderResult(loanId, "sent") },
  failures: { route: FAILURES, body: () => failureReport() },
};
const ROUTE_NAMES = Object.keys(ROUTES) as Array<keyof typeof ROUTES>;

const REFUSALS: Array<{ what: string; reason: string; send: Send }> = [
  { what: "not signed", reason: "missing", send: { secret: null } },
  {
    what: "signed in the wrong form",
    reason: "malformed",
    send: {
      headers: { [TIMESTAMP_HEADER]: "yesterday", [SIGNATURE_HEADER]: "nope" },
    },
  },
  {
    what: "signed for another path",
    reason: "mismatch",
    send: { signed: { path: "/automation/elsewhere" } },
  },
  {
    what: "signed for another body",
    reason: "mismatch",
    send: { signed: { body: "{}" } },
  },
  {
    what: "signed with another secret",
    reason: "mismatch",
    send: { secret: OTHER_SECRET },
  },
  {
    // The secret this app signs its own requests to n8n with, which is set on the deployment too.
    // Anyone who has seen one of those requests has seen what it is signed with, so it must not
    // open these routes.
    what: "signed with the secret for requests to n8n",
    reason: "mismatch",
    send: { secret: TO_N8N_SECRET },
  },
  { what: "six minutes old", reason: "stale", send: { ageMs: 6 * 60_000 } },
  {
    what: "six minutes ahead of the clock",
    reason: "stale",
    send: { ageMs: -6 * 60_000 },
  },
];

const UNAUTHORIZED = '{"error":"unauthorized"}';

test.each(
  ROUTE_NAMES.flatMap((name) =>
    REFUSALS.map((refusal) => ({ name, ...refusal })),
  ),
)(
  "$name refuses a request that is $what, and writes nothing",
  async ({ name, reason, send }) => {
    const { t, ada, bob, toolId } = await board();
    const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
    const { route, body } = ROUTES[name];

    const answer = await call(t, route, { body: body(loanId), ...send });

    expect(answer.status).toBe(401);
    expect(answer.text).toBe(UNAUTHORIZED);
    expect(answer.type).toContain("application/json");
    // The reason goes to the log and nothing else does: not the secret, a signature, or anything
    // from the body.
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain(reason);
    for (const kept of [SECRET, TO_N8N_SECRET, "v1=", loanId, "email service"]) {
      expect(logged).not.toContain(kept);
    }
    expect(await written(t)).toEqual(NOTHING);
  },
);

// A secret that is not set properly switches the link off: even a request signed with that very
// text is refused.
test.each(
  ROUTE_NAMES.flatMap((name) =>
    [
      { what: "not set", value: undefined },
      { what: "too short", value: "cd".repeat(31) },
      { what: "not lowercase hex", value: "CD".repeat(32) },
    ].map((setting) => ({ name, ...setting })),
  ),
)(
  "$name refuses everything while the secret is $what",
  async ({ name, value }) => {
    vi.stubEnv("N8N_TO_LENDLOOP_SECRET", value);
    const { t, ada, bob, toolId } = await board();
    const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
    const { route, body } = ROUTES[name];

    const answer = await call(t, route, {
      body: body(loanId),
      secret: value ?? SECRET,
    });

    expect(answer.status).toBe(401);
    expect(answer.text).toBe(UNAUTHORIZED);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain("not_configured");
    expect(await written(t)).toEqual(NOTHING);
  },
);

test.each([4 * 60_000, -4 * 60_000])(
  "accepts a signature made %i ms ago, inside the five minutes allowed",
  async (ageMs) => {
    const { t } = await board();

    const answer = await call(t, OVERDUE, { ageMs });

    expect(answer.status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  },
);

test("the query string is part of what is signed", async () => {
  const { t } = await board();
  const route: Route = { method: "GET", path: "/automation/overdue?page=2" };

  const unsignedQuery = await call(t, route, {
    signed: { path: "/automation/overdue" },
  });
  expect(unsignedQuery.status).toBe(401);

  const signedQuery = await call(t, route);
  expect(signedQuery.status).toBe(200);
});

test("each route answers only to its own method", async () => {
  const { t } = await board();

  for (const route of [
    { method: "POST", path: OVERDUE.path },
    { method: "GET", path: RESULTS.path },
    { method: "GET", path: FAILURES.path },
  ] as const) {
    expect((await call(t, route)).status).toBe(404);
  }
});

// The list of overdue loans carries the addresses of borrowers, and every answer comes out of the same
// place, so none of them may be kept by a cache on the way.
test.each<{
  what: string;
  status: number;
  send: (t: Tester) => ReturnType<typeof call>;
}>([
  {
    what: "the list of overdue loans",
    status: 200,
    send: (t) => call(t, OVERDUE),
  },
  {
    what: "a request that is not signed",
    status: 401,
    send: (t) => call(t, OVERDUE, { secret: null }),
  },
  {
    what: "a body that is too big",
    status: 413,
    send: (t) => call(t, RESULTS, { body: "x".repeat(16 * 1024 + 1) }),
  },
  {
    what: "a result that is not understood",
    status: 400,
    send: (t) => call(t, RESULTS, { body: "not json" }),
  },
  {
    what: "a result about something that is not there",
    status: 404,
    send: (t) => call(t, RESULTS, { body: notificationResult("evt-nope", "sent") }),
  },
  {
    what: "a list asked for with no address of the app set",
    status: 503,
    send: (t) => {
      vi.stubEnv("APP_URL", undefined);
      return call(t, OVERDUE);
    },
  },
])("the answer to $what, $status, says that it is not to be cached", async ({ status, send }) => {
  const { t } = await board();

  const answer = await send(t);

  expect(answer.status).toBe(status);
  expect(answer.cache).toBe("no-store");
});

// ---- the size of a request --------------------------------------------------------------

const MAX_BODY = 16 * 1024;
const byteLength = (text: string) => new TextEncoder().encode(text).length;

// A failure report that is exactly this many bytes long, padded out with its message.
function failureReportOf(bytes: number) {
  const padding = bytes - byteLength(failureReport({ message: "" }));
  return failureReport({ message: "x".repeat(padding) });
}

test("takes a body of 16 KB and answers 413 to one byte more, before the signature is looked at", async () => {
  const { t } = await board();
  const exact = failureReportOf(MAX_BODY);
  const over = failureReportOf(MAX_BODY + 1);
  expect(byteLength(exact)).toBe(MAX_BODY);
  expect(byteLength(over)).toBe(MAX_BODY + 1);

  const taken = await call(t, FAILURES, { body: exact });
  expect(taken.status).toBe(200);
  expect(taken.body).toEqual({ recorded: true });

  const signed = await call(t, FAILURES, { body: over });
  expect(signed.status).toBe(413);
  expect(signed.type).toContain("application/json");

  // Too big is too big whoever sends it, and the signature is never read for it.
  const unsigned = await call(t, RESULTS, { body: over, secret: null });
  expect(unsigned.status).toBe(413);
  expect(warn).not.toHaveBeenCalled();
  expect(await failures(t)).toHaveLength(1);
});

test("counts the size of a body in bytes, not characters", async () => {
  const { t } = await board();
  // "é" is two bytes: this is 8,192 characters and exactly 16 KB, which is let through to be
  // refused as not JSON, and one more is 16,386 bytes in 8,193 characters.
  const exact = await call(t, RESULTS, { body: "é".repeat(MAX_BODY / 2) });
  expect(exact.status).toBe(400);

  const over = await call(t, RESULTS, { body: "é".repeat(MAX_BODY / 2 + 1) });
  expect(over.status).toBe(413);
  expect(await written(t)).toEqual(NOTHING);
});

// The limit is met before the signature is checked, so anyone who can reach the address meets it, and
// it has to hold before the body is read, not after: what matters is how much a caller can make the
// app take in. These requests are unsigned on purpose.
test("a request that says it is over 16 KB gets 413 at once, and none of its body is read", async () => {
  const { t } = await board();

  const answer = await call(t, RESULTS, {
    body: "x".repeat(100),
    secret: null,
    pieceBytes: 50,
    declaredLength: 20_000,
  });

  expect(answer.status).toBe(413);
  expect(answer.text).toBe('{"error":"payload too large"}');
  expect(answer.type).toContain("application/json");
  expect(answer.stream).toEqual({ asked: 0, cancelled: false });
  expect(warn).not.toHaveBeenCalled();
  expect(await written(t)).toEqual(NOTHING);
});

test("a streamed body with no length is read only up to the limit, then dropped with a 413", async () => {
  const { t } = await board();

  const answer = await call(t, RESULTS, {
    body: "x".repeat(20_000),
    secret: null,
    pieceBytes: 1000,
  });

  expect(answer.status).toBe(413);
  expect(answer.text).toBe('{"error":"payload too large"}');
  // The reader took pieces up to the first one that passed the limit, gave up there, and left the
  // rest of the 20,000 bytes unread.
  expect(answer.stream?.cancelled).toBe(true);
  expect(answer.stream!.asked).toBeGreaterThan(MAX_BODY);
  expect(answer.stream!.asked).toBeLessThanOrEqual(MAX_BODY + 1000);
  expect(warn).not.toHaveBeenCalled();
  expect(await written(t)).toEqual(NOTHING);
});

// Exactly 16 KB is a size that is let through. What is refused then is the missing signature, and one
// byte more is refused for its size.
test.each([
  { how: "whole", pieceBytes: undefined },
  { how: "in pieces of 1,000 bytes", pieceBytes: 1000 },
])("a body of exactly 16 KB that arrives $how reaches the signature check", async ({ pieceBytes }) => {
  const { t } = await board();

  const answer = await call(t, RESULTS, {
    body: "x".repeat(MAX_BODY),
    secret: null,
    pieceBytes,
  });

  expect(answer.status).toBe(401);
  expect(answer.text).toBe(UNAUTHORIZED);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warn.mock.calls)).toContain("missing");
  expect(answer.stream?.cancelled ?? false).toBe(false);
});

test("a body of 16 KB and one byte that arrives in pieces gets 413", async () => {
  const { t } = await board();

  const answer = await call(t, RESULTS, {
    body: "x".repeat(MAX_BODY + 1),
    secret: null,
    pieceBytes: 1000,
  });

  expect(answer.status).toBe(413);
  expect(answer.stream?.cancelled).toBe(true);
});

test("a body in pieces is counted in bytes, whatever the characters, and a character split between two pieces is whole again", async () => {
  const { t } = await board();
  // "é" is two bytes. Pieces of 1,001 bytes cut some of them in two.
  const exact = await call(t, RESULTS, {
    body: "é".repeat(MAX_BODY / 2),
    pieceBytes: 1001,
  });
  expect(exact.status).toBe(400);
  const over = await call(t, RESULTS, {
    body: "é".repeat(MAX_BODY / 2 + 1),
    pieceBytes: 1001,
  });
  expect(over.status).toBe(413);

  // Signed over the text as it was written, so one that comes out any different would be refused.
  // A piece of a single byte cuts every accented letter in two.
  const report = failureReport({ workflow: "Café", message: "Crème brûlée" });
  const signed = await call(t, FAILURES, { body: report, pieceBytes: 1 });
  expect(signed.status).toBe(200);
  expect(signed.body).toEqual({ recorded: true });
  expect(await failures(t)).toEqual([
    expect.objectContaining({ workflow: "Café", message: "Crème brûlée" }),
  ]);
  expect(warn).not.toHaveBeenCalled();
});

// ---- the list of loans that are overdue -------------------------------------------------

test("lists a loan that is overdue, with what its reminder needs and nothing more", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });

  const answer = await call(t, OVERDUE);

  expect(answer.status).toBe(200);
  expect(answer.type).toContain("application/json");
  expect(answer.body).toEqual({
    date: TODAY,
    paused: false,
    heldBackForLimit: 0,
    reminders: [
      {
        loanId,
        date: TODAY,
        toolName: "Cordless drill",
        endDate: YESTERDAY,
        daysOverdue: 1,
        recipient: { firstName: "Bob", email: "bob@lendloop.test" },
        ownerFirstName: "Ada",
        link: `${APP_URL}/loans/${loanId}`,
      },
    ],
  });
  // No surname, no address but the borrower's own, and no id of a person.
  for (const hidden of ["Stone", "Lovelace", "ada@lendloop.test", ada, bob]) {
    expect(answer.text).not.toContain(hidden);
  }
  // Asking again lists it again, once: reading the list uses nothing up.
  expect((await call(t, OVERDUE)).body).toEqual(answer.body);
  expect(warn).not.toHaveBeenCalled();
});

test("leaves out seed borrowers, returned loans and loans that have not run out", async () => {
  const { t, ada, bob, toolId } = await board();
  const loan = (borrowerId: Id<"users">, fields: LoanFields = {}) =>
    addLoan(t, { toolId, ownerId: ada, borrowerId }, fields);
  const eve = await addUser(t, {
    firstName: "Eve",
    surname: "Park",
    email: "eve@lendloop.test",
  });
  const due = await loan(eve);

  // Seed users stand in for people in the demo data, and are never written to.
  for (const seed of [
    { firstName: "Sam", surname: "Seed", email: "sam@example.com" },
    { firstName: "Cat", surname: "Seed", email: "Cat@Example.COM" },
    { firstName: "Dan", surname: "Seed" },
  ]) {
    await loan(await addUser(t, seed));
  }
  // A borrower whose row has gone has no address either.
  const gone = await addUser(t, {
    firstName: "Gus",
    surname: "Gone",
    email: "gus@lendloop.test",
  });
  await loan(gone);
  await t.run((ctx) => ctx.db.delete(gone));

  // Loans that are not overdue, each for its own reason.
  await loan(bob, { status: "returned", returnedAt: Date.now() });
  await loan(bob, { returnedAt: Date.now() });
  // The last day is a day of the loan: it is not overdue until the day after.
  await loan(bob, { endDate: TODAY });
  await loan(bob, { endDate: "2026-12-11" });
  for (const status of ["requested", "declined", "cancelled"] as const) {
    await loan(bob, { status });
  }

  const answer = await call(t, OVERDUE);

  expect(listed(answer)).toEqual([due]);
  expect((answer.body as DueReminders).heldBackForLimit).toBe(0);
});

test("a sent reminder takes the loan off the list for today, and a failed one does not", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
  const post = (outcome: Outcome, date = TODAY) =>
    call(t, RESULTS, { body: reminderResult(loanId, outcome, { date }) });
  const stillListed = async () => listed(await call(t, OVERDUE));

  expect(await stillListed()).toEqual([loanId]);
  await post("failed");
  expect(await stillListed()).toEqual([loanId]);
  // What was sent for another day says nothing about today.
  await post("sent", YESTERDAY);
  expect(await stillListed()).toEqual([loanId]);
  await post("sent");
  expect(await stillListed()).toEqual([]);

  // The next day it is due again, a day later.
  vi.setSystemTime(new Date("2026-12-11T12:00:00Z"));
  const tomorrow = await call(t, OVERDUE);
  expect(listed(tomorrow)).toEqual([loanId]);
  expect(reminders(tomorrow)[0]).toMatchObject({
    date: "2026-12-11",
    daysOverdue: 2,
  });
});

// Reminders stop after 14 days: a loan is due one only while it is 1 to 14 days past its last day.
test("a loan that ended 1 or 14 days ago is due, and one that ended 15 days ago, or today, is not", async () => {
  const { t, ada, bob, toolId } = await board();
  const loan = (endDate: string) =>
    addLoan(t, { toolId, ownerId: ada, borrowerId: bob }, { endDate });
  const oneDay = await loan("2026-12-09");
  const fourteenDays = await loan("2026-11-26");
  await loan("2026-11-25");
  await loan("2026-10-01");
  await loan(TODAY);

  const answer = await call(t, OVERDUE);

  expect(new Set(listed(answer))).toEqual(new Set([oneDay, fourteenDays]));
  expect(
    new Map(reminders(answer).map((r) => [r.loanId, r.daysOverdue])),
  ).toEqual(
    new Map([
      [oneDay, 1],
      [fourteenDays, 14],
    ]),
  );
  // A loan past the cap is left out, not held back for the day's limit.
  expect((answer.body as DueReminders).heldBackForLimit).toBe(0);
});

test("the 14 days are counted in UTC: a loan is due on day 14 and not at midnight UTC after it", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(
    t,
    { toolId, ownerId: ada, borrowerId: bob },
    { endDate: TODAY },
  );

  vi.setSystemTime(new Date("2026-12-24T23:59:59Z"));
  expect(listed(await call(t, OVERDUE))).toEqual([loanId]);

  vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
  expect(listed(await call(t, OVERDUE))).toEqual([]);
});

test("loans past the cap do not use up the day's limit or count as held back", async () => {
  const { t, ada, bob, toolId } = await board();
  const loan = (endDate: string) =>
    addLoan(t, { toolId, ownerId: ada, borrowerId: bob }, { endDate });
  // The oldest loans would lead the order, so if the cap came after the limit they would take
  // the room.
  for (let i = 0; i < EMAIL_DAILY_CAP; i++) await loan("2026-10-01");
  const recent = await loan(YESTERDAY);
  await setEmailsSent(t, TODAY, EMAIL_DAILY_CAP - 1);

  const answer = await call(t, OVERDUE);

  expect(listed(answer)).toEqual([recent]);
  expect((answer.body as DueReminders).heldBackForLimit).toBe(0);
});

// Four loans, in the order they were made. Most overdue first, and the loan made first among
// loans that ended on the same day: that is the order the day's limit trims from the end of.
async function fourLateLoans() {
  const { t, ada, bob, toolId } = await board();
  const loan = (endDate: string) =>
    addLoan(t, { toolId, ownerId: ada, borrowerId: bob }, { endDate });
  const twoDaysA = await loan("2026-12-08");
  const fiveDays = await loan("2026-12-05");
  const twoDaysB = await loan("2026-12-08");
  const oneDay = await loan(YESTERDAY);
  return { t, order: [fiveDays, twoDaysA, twoDaysB, oneDay] };
}

test.each([
  { counted: 0, kept: 4 },
  { counted: EMAIL_DAILY_CAP - 2, kept: 2 },
  { counted: EMAIL_DAILY_CAP - 1, kept: 1 },
  { counted: EMAIL_DAILY_CAP, kept: 0 },
  { counted: EMAIL_DAILY_CAP + 10, kept: 0 },
])(
  "with $counted emails counted today it lists $kept of four and says how many it held back",
  async ({ counted, kept }) => {
    const { t, order } = await fourLateLoans();
    if (counted > 0) await setEmailsSent(t, TODAY, counted);

    const answer = await call(t, OVERDUE);

    expect(listed(answer)).toEqual(order.slice(0, kept));
    expect((answer.body as DueReminders).heldBackForLimit).toBe(4 - kept);
  },
);

test("only today's emails use up today's room", async () => {
  const { t, order } = await fourLateLoans();
  await setEmailsSent(t, YESTERDAY, EMAIL_DAILY_CAP);

  expect(listed(await call(t, OVERDUE))).toEqual(order);
});

test("each reminder that is sent uses up one email of the day's room", async () => {
  const { t, order } = await fourLateLoans();
  await setEmailsSent(t, TODAY, EMAIL_DAILY_CAP - 1);
  const [first, ...others] = order;

  const before = await call(t, OVERDUE);
  expect(listed(before)).toEqual([first]);
  expect((before.body as DueReminders).heldBackForLimit).toBe(3);

  await call(t, RESULTS, { body: reminderResult(first, "sent") });

  const after = await call(t, OVERDUE);
  expect(listed(after)).toEqual([]);
  expect((after.body as DueReminders).heldBackForLimit).toBe(others.length);
  expect(await emailsOn(t, TODAY)).toBe(EMAIL_DAILY_CAP);
});

test("while notifications are paused the list is empty and nothing is held back", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
  const settings = await t.run((ctx) =>
    ctx.db.insert("automationSettings", { notificationsPaused: true }),
  );

  const paused = await call(t, OVERDUE);
  expect(paused.status).toBe(200);
  expect(paused.body).toEqual({
    date: TODAY,
    paused: true,
    reminders: [],
    heldBackForLimit: 0,
  });

  await t.run((ctx) => ctx.db.patch(settings, { notificationsPaused: false }));
  expect(listed(await call(t, OVERDUE))).toEqual([loanId]);
});

test.each([
  { what: "is not set", value: undefined },
  { what: "is blank", value: "  " },
  // Without http:// or https:// in front of it, it is not an address a link can be made from.
  { what: "has no scheme", value: "localhost:3000" },
])(
  "answers 503 when the address of the app $what, once the signature has been checked",
  async ({ value }) => {
    vi.stubEnv("APP_URL", value);
    const { t, ada, bob, toolId } = await board();
    await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });

    const answer = await call(t, OVERDUE);
    expect(answer.status).toBe(503);
    expect(answer.text).toBe('{"error":"not configured"}');
    expect(answer.type).toContain("application/json");

    // Whoever is not allowed in is told nothing about the settings.
    const unsigned = await call(t, OVERDUE, { secret: null });
    expect(unsigned.status).toBe(401);
    expect(unsigned.text).toBe(UNAUTHORIZED);
  },
);

test.each([
  { appUrl: "http://localhost:3000", base: "http://localhost:3000" },
  { appUrl: "http://localhost:3000/", base: "http://localhost:3000" },
  { appUrl: " http://localhost:3000/ ", base: "http://localhost:3000" },
  // A newline from pasting it goes too, with every slash at the end, as in the links of the
  // notifications.
  { appUrl: "http://localhost:3000/\n", base: "http://localhost:3000" },
  { appUrl: "http://localhost:3000//", base: "http://localhost:3000" },
  { appUrl: "https://lendloop.test/app/", base: "https://lendloop.test/app" },
])(
  "links to the loan with one slash after the address of the app, $appUrl",
  async ({ appUrl, base }) => {
    vi.stubEnv("APP_URL", appUrl);
    const { t, ada, bob, toolId } = await board();
    const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });

    const answer = await call(t, OVERDUE);

    expect(reminders(answer)[0].link).toBe(`${base}/loans/${loanId}`);
  },
);

test("counts the whole days since the last day of the loan", async () => {
  const { t, ada, bob, toolId } = await board();
  const loan = (endDate: string) =>
    addLoan(t, { toolId, ownerId: ada, borrowerId: bob }, { endDate });
  const expected = new Map([
    [await loan(YESTERDAY), 1],
    [await loan("2026-12-05"), 5],
    // Across a month end. A loan older than the 14 days reminders go on for is not listed, so the
    // count across a year is checked on daysBetween itself.
    [await loan("2026-11-30"), 10],
    [await loan("2026-11-26"), 14],
  ]);

  const answer = await call(t, OVERDUE);

  expect(
    new Map(reminders(answer).map((r) => [r.loanId, r.daysOverdue])),
  ).toEqual(expected);
});

test("the day is the UTC day: a loan turns overdue, and a day older, at midnight UTC", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(
    t,
    { toolId, ownerId: ada, borrowerId: bob },
    { endDate: TODAY },
  );

  vi.setSystemTime(new Date("2026-12-10T23:59:59Z"));
  expect(listed(await call(t, OVERDUE))).toEqual([]);

  vi.setSystemTime(new Date("2026-12-11T00:00:00Z"));
  const nextDay = await call(t, OVERDUE);
  expect(nextDay.body).toMatchObject({ date: "2026-12-11" });
  expect(reminders(nextDay)).toEqual([
    expect.objectContaining({ loanId, date: "2026-12-11", daysOverdue: 1 }),
  ]);

  vi.setSystemTime(new Date("2026-12-12T00:00:00Z"));
  expect(reminders(await call(t, OVERDUE))[0].daysOverdue).toBe(2);
});

test("still reminds about a listing an admin took down, and names what is gone neutrally", async () => {
  const { t, ada, bob, toolId } = await board();
  const cleo = await addUser(t, {
    firstName: "Cleo",
    surname: "Park",
    email: "cleo@lendloop.test",
  });
  // The listing was taken down, but the tool is still out, and still has its name.
  const hedge = await t.run((ctx) =>
    ctx.db.insert("tools", {
      ownerId: ada,
      name: "Hedge trimmer",
      category: "garden",
      condition: "fair",
      description: "Petrol.",
      removedAt: Date.now(),
      removedBy: ada,
      removedReason: "Not a tool",
    }),
  );
  const takenDown = await addLoan(t, {
    toolId: hedge,
    ownerId: ada,
    borrowerId: bob,
  });
  // A listing and an owner whose rows have been deleted outright.
  const orphan = await addLoan(t, {
    toolId,
    ownerId: cleo,
    borrowerId: bob,
  });
  await t.run(async (ctx) => {
    await ctx.db.delete(toolId);
    await ctx.db.delete(cleo);
  });

  const answer = await call(t, OVERDUE);

  expect(
    Object.fromEntries(
      reminders(answer).map((r) => [r.loanId, [r.toolName, r.ownerFirstName]]),
    ),
  ).toEqual({
    [takenDown]: ["Hedge trimmer", "Ada"],
    [orphan]: ["Removed listing", "Neighbour"],
  });
});

// ---- the results n8n reports ------------------------------------------------------------

test("records how a notification went, with the loan and the person from its outbox row", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
  const outboxId = await addOutboxRow(t, {
    eventId: "evt-approved",
    type: "approved",
    loanId,
    toolId,
    recipientId: bob,
  });

  const first = await call(t, RESULTS, {
    body: notificationResult("evt-approved", "sent"),
  });

  expect(first.status).toBe(200);
  expect(first.type).toContain("application/json");
  expect(first.body).toEqual({ recorded: true });
  const [row, ...rest] = await events(t);
  expect(rest).toEqual([]);
  expect(row).toMatchObject({
    key: "notification:evt-approved",
    kind: "notification",
    outboxId,
    loanId,
    recipientId: bob,
    outcome: "sent",
  });
  expect(row).not.toHaveProperty("error");

  // The same answer again changes nothing. A notification was counted when it was claimed, so
  // its result adds nothing to the day's emails.
  const again = await call(t, RESULTS, {
    body: notificationResult("evt-approved", "sent"),
  });
  expect(again.status).toBe(200);
  expect(again.body).toEqual({ recorded: false });
  expect(await events(t)).toHaveLength(1);
  expect(await emailsOn(t, TODAY)).toBe(0);
});

// The word back is what the health looks for to tell an email n8n has dealt with from one it took and
// lost. Sent or failed, the first report marks the email's row, and a later one does not move it.
test.each(["sent", "failed"] as const)(
  "a notification result of %s marks the outbox row as reported, once",
  async (outcome) => {
    const { t, ada, bob, toolId } = await board();
    const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
    const outboxId = await addOutboxRow(t, {
      eventId: "evt-1",
      type: "approved",
      loanId,
      toolId,
      recipientId: bob,
    });
    // Nothing at all comes back from the test runner as null.
    const reportedAt = () =>
      t.run(async (ctx) => (await ctx.db.get(outboxId))!.reportedAt ?? null);
    expect(await reportedAt()).toBeNull();

    await call(t, RESULTS, { body: notificationResult("evt-1", outcome) });
    const first = await reportedAt();
    // The time of the report, to within the few milliseconds the test runner's own clock moves on.
    expect(Math.abs(first! - Date.parse(NOW))).toBeLessThanOrEqual(5);

    vi.setSystemTime(new Date("2026-12-10T12:30:00Z"));
    await call(t, RESULTS, { body: notificationResult("evt-1", outcome) });
    expect(await reportedAt()).toBe(first);
  },
);

test("the result for a takedown notice has no loan, because its outbox row has none", async () => {
  const { t, ada, toolId } = await board();
  const outboxId = await addOutboxRow(t, {
    eventId: "evt-takedown",
    type: "listing_taken_down",
    toolId,
    recipientId: ada,
  });

  await call(t, RESULTS, { body: notificationResult("evt-takedown", "sent") });

  const [row] = await events(t);
  expect(row).toMatchObject({ outboxId, recipientId: ada, outcome: "sent" });
  expect(row).not.toHaveProperty("loanId");
});

test("records how a reminder went, for the borrower, and counts the email only when it was sent", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });

  const failed = await call(t, RESULTS, {
    body: reminderResult(loanId, "failed", { error: "HTTP 429" }),
  });
  expect(failed.body).toEqual({ recorded: true });
  expect(await emailsOn(t, TODAY)).toBe(0);

  const sent = await call(t, RESULTS, { body: reminderResult(loanId, "sent") });
  expect(sent.body).toEqual({ recorded: true });
  expect(await emailsOn(t, TODAY)).toBe(1);

  const [row, ...rest] = await events(t);
  expect(rest).toEqual([]);
  expect(row).toMatchObject({
    key: `overdue:${loanId}:${TODAY}`,
    kind: "reminder",
    loanId,
    recipientId: bob,
    outcome: "sent",
  });
  expect(row).not.toHaveProperty("outboxId");
  expect(row).not.toHaveProperty("error");
});

test("a reminder uses up the room of the day its result arrives, not of the day it is for", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });

  await call(t, RESULTS, {
    body: reminderResult(loanId, "sent", { date: YESTERDAY }),
  });

  const [row] = await events(t);
  expect(row.key).toBe(`overdue:${loanId}:${YESTERDAY}`);
  expect(await emailsOn(t, TODAY)).toBe(1);
  expect(await emailsOn(t, YESTERDAY)).toBe(0);
});

// The ways results can follow each other for one notification or one reminder. The same answer
// twice is recorded once. A failure is replaced by a send, since a retry can succeed, but a send
// is never undone by a failure that comes in late. Each step carries an error, and only the
// failure that was recorded keeps it.
const SEQUENCES: Array<{
  steps: Outcome[];
  recorded: boolean[];
  final: Outcome;
}> = [
  { steps: ["sent"], recorded: [true], final: "sent" },
  { steps: ["failed"], recorded: [true], final: "failed" },
  { steps: ["sent", "sent"], recorded: [true, false], final: "sent" },
  { steps: ["failed", "failed"], recorded: [true, false], final: "failed" },
  { steps: ["failed", "sent"], recorded: [true, true], final: "sent" },
  { steps: ["sent", "failed"], recorded: [true, false], final: "sent" },
  {
    steps: ["failed", "sent", "failed", "sent"],
    recorded: [true, true, false, false],
    final: "sent",
  },
];

test.each(
  (["notification", "reminder"] as const).flatMap((kind) =>
    SEQUENCES.map((sequence) => ({ kind, ...sequence })),
  ),
)(
  "$kind results $steps are recorded as $recorded and end as $final",
  async ({ kind, steps, recorded, final }) => {
    const { t, ada, bob, toolId } = await board();
    const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
    await addOutboxRow(t, {
      eventId: "evt-1",
      type: "approved",
      loanId,
      toolId,
      recipientId: bob,
    });
    const post = (outcome: Outcome, step: number) =>
      call(t, RESULTS, {
        body:
          kind === "notification"
            ? notificationResult("evt-1", outcome, { error: `try ${step}` })
            : reminderResult(loanId, outcome, { error: `try ${step}` }),
      });

    const answers: unknown[] = [];
    for (const [step, outcome] of steps.entries()) {
      answers.push((await post(outcome, step)).body);
    }

    expect(answers).toEqual(recorded.map((recorded) => ({ recorded })));
    const rows = await events(t);
    expect(rows).toHaveLength(1);
    expect(rows[0].outcome).toBe(final);
    if (final === "failed") {
      expect(rows[0].error).toBe("try 0");
    } else {
      expect(rows[0]).not.toHaveProperty("error");
    }
    // A reminder that was sent uses one email of the day's room, however often it was reported.
    expect(await emailsOn(t, TODAY)).toBe(
      kind === "reminder" && steps.includes("sent") ? 1 : 0,
    );
  },
);

test("stores an error trimmed and cut to 500 characters, and none when it is blank", async () => {
  const { t, bob, toolId, ada } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
  await addOutboxRow(t, {
    eventId: "evt-1",
    type: "approved",
    loanId,
    toolId,
    recipientId: bob,
  });
  await addOutboxRow(t, {
    eventId: "evt-2",
    type: "approved",
    loanId,
    toolId,
    recipientId: bob,
  });

  await call(t, RESULTS, {
    body: notificationResult("evt-1", "failed", {
      error: `  ${"x".repeat(600)}  `,
    }),
  });
  await call(t, RESULTS, {
    body: notificationResult("evt-2", "failed", { error: "   " }),
  });

  const [long, blank] = await events(t);
  expect(long.error).toBe("x".repeat(500));
  expect(blank).not.toHaveProperty("error");
});

// What n8n says went wrong can quote an address, so it is hidden at this end as well, where text
// from outside comes in, whatever n8n's own workflows did to it.
test.each(["notification", "reminder"] as const)(
  "hides an address in the error of a failed %s, and keeps the rest of it",
  async (kind) => {
    const { t, ada, bob, toolId } = await board();
    const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
    await addOutboxRow(t, {
      eventId: "evt-1",
      type: "approved",
      loanId,
      toolId,
      recipientId: bob,
    });
    const error = "Resend 422 for ada@lendloop.test";

    const answer = await call(t, RESULTS, {
      body:
        kind === "notification"
          ? notificationResult("evt-1", "failed", { error })
          : reminderResult(loanId, "failed", { error }),
    });

    expect(answer.body).toEqual({ recorded: true });
    const [row] = await events(t);
    expect(row.error).toBe("Resend 422 for [email]");
    expect(JSON.stringify(row)).not.toContain("ada@lendloop.test");
  },
);

// Convex refuses a string with half of a character in it, as the argument of a function, and that
// would be a 500 that n8n retries three times and then loses. The cut at 500 characters can leave
// half of an emoji, so the text is made whole before it is passed on.
test("an error whose cut leaves half an emoji is stored with a replacement character, not refused", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
  await addOutboxRow(t, {
    eventId: "evt-1",
    type: "approved",
    loanId,
    toolId,
    recipientId: bob,
  });

  const answer = await call(t, RESULTS, {
    body: notificationResult("evt-1", "failed", { error: `${"x".repeat(499)}😀` }),
  });

  expect(answer.status).toBe(200);
  expect(answer.body).toEqual({ recorded: true });
  const [row] = await events(t);
  expect(row.error).toBe(`${"x".repeat(499)}�`);
});

// Ids that point at nothing, for results about an event or a loan that is not there.
type Missing = { user: Id<"users">; deleted: Id<"loans"> };

const UNKNOWN_TARGETS: Array<{ what: string; body: (m: Missing) => string }> = [
  {
    what: "an event with no outbox row",
    body: () => notificationResult("evt-nope", "sent"),
  },
  {
    what: "a loan id that is not an id",
    body: () => reminderResult("not-an-id", "sent"),
  },
  {
    what: "the id of something that is not a loan",
    body: (missing) => reminderResult(missing.user, "sent"),
  },
  {
    what: "a loan that has been deleted",
    body: (missing) => reminderResult(missing.deleted, "sent"),
  },
];

test.each(UNKNOWN_TARGETS)(
  "answers 404 for $what, and writes nothing",
  async ({ body }) => {
    const { t, ada, bob, toolId } = await board();
    const deleted = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
    await t.run((ctx) => ctx.db.delete(deleted));

    const answer = await call(t, RESULTS, {
      body: body({ user: ada, deleted }),
    });

    expect(answer.status).toBe(404);
    expect(answer.text).toBe('{"error":"not found"}');
    expect(answer.type).toContain("application/json");
    expect(await written(t)).toEqual(NOTHING);
  },
);

const BAD_RESULTS: Array<{
  what: string;
  body: (loanId: Id<"loans">) => string;
}> = [
  { what: "text that is not JSON", body: () => "not json" },
  { what: "an empty body", body: () => "" },
  { what: "an array", body: () => "[]" },
  { what: "null", body: () => "null" },
  { what: "a number", body: () => "42" },
  {
    what: "no kind",
    body: (id) => reminderResult(id, "sent", { kind: undefined }),
  },
  {
    what: "a kind it does not know",
    body: (id) => reminderResult(id, "sent", { kind: "digest" }),
  },
  {
    what: "a notification with no event id",
    body: () => notificationResult("evt-1", "sent", { eventId: undefined }),
  },
  {
    what: "a notification with a blank event id",
    body: () => notificationResult("evt-1", "sent", { eventId: "  " }),
  },
  {
    what: "a notification whose event id is a number",
    body: () => notificationResult("evt-1", "sent", { eventId: 7 }),
  },
  {
    what: "a reminder with no loan id",
    body: (id) => reminderResult(id, "sent", { loanId: undefined }),
  },
  {
    what: "a reminder with no date",
    body: (id) => reminderResult(id, "sent", { date: undefined }),
  },
  {
    what: "a reminder for a day that does not exist",
    body: (id) => reminderResult(id, "sent", { date: "2026-02-30" }),
  },
  {
    what: "a reminder with a date in another form",
    body: (id) => reminderResult(id, "sent", { date: "10/12/2026" }),
  },
  {
    what: "a reminder whose date is a number",
    body: (id) => reminderResult(id, "sent", { date: 20261210 }),
  },
  {
    what: "no outcome",
    body: (id) => reminderResult(id, "sent", { outcome: undefined }),
  },
  {
    what: "an outcome it does not know",
    body: (id) => reminderResult(id, "sent", { outcome: "delivered" }),
  },
  {
    what: "an error that is not text",
    body: (id) => reminderResult(id, "failed", { error: 5 }),
  },
];

test.each(BAD_RESULTS)(
  "answers 400 to $what, and writes nothing",
  async ({ body }) => {
    const { t, ada, bob, toolId } = await board();
    const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
    // The event and the loan are real, so what is refused is the request.
    await addOutboxRow(t, {
      eventId: "evt-1",
      type: "approved",
      loanId,
      toolId,
      recipientId: bob,
    });

    const answer = await call(t, RESULTS, { body: body(loanId) });

    expect(answer.status).toBe(400);
    expect(answer.text).toBe('{"error":"bad request"}');
    expect(answer.type).toContain("application/json");
    expect(await written(t)).toEqual(NOTHING);
  },
);

// ---- the failures n8n reports -----------------------------------------------------------

test("records a failed run of a workflow", async () => {
  const { t } = await board();

  const answer = await call(t, FAILURES, { body: failureReport() });

  expect(answer.status).toBe(200);
  expect(answer.type).toContain("application/json");
  expect(answer.body).toEqual({ recorded: true });
  expect(await failures(t)).toEqual([
    expect.objectContaining({
      executionId: "231",
      workflow: "LendLoop notifications",
      node: "Send email",
      message: "The email service said no",
    }),
  ]);
});

test("a run that is reported again adds no row, and another run adds one", async () => {
  const { t } = await board();

  await call(t, FAILURES, { body: failureReport() });
  const again = await call(t, FAILURES, {
    body: failureReport({ message: "Said again" }),
  });
  expect(again.status).toBe(200);
  expect(again.body).toEqual({ recorded: false });
  const [kept, ...rest] = await failures(t);
  expect(rest).toEqual([]);
  expect(kept.message).toBe("The email service said no");

  const other = await call(t, FAILURES, {
    body: failureReport({ executionId: "232" }),
  });
  expect(other.body).toEqual({ recorded: true });
  expect(await failures(t)).toHaveLength(2);
});

test("cuts and trims the text of a report, and leaves out a node it is not told", async () => {
  const { t } = await board();

  await call(t, FAILURES, {
    body: failureReport({
      executionId: "1",
      message: `  ${"y".repeat(600)} `,
      node: undefined,
    }),
  });
  await call(t, FAILURES, {
    body: failureReport({ executionId: "2", node: "   " }),
  });

  const [first, second] = await failures(t);
  expect(first.message).toBe("y".repeat(500));
  expect(first).not.toHaveProperty("node");
  expect(second).not.toHaveProperty("node");
});

test("hides an address in the workflow, the node and the message of a report", async () => {
  const { t } = await board();

  const answer = await call(t, FAILURES, {
    body: failureReport({
      workflow: "Mail for ada@lendloop.test",
      node: "Send to ada@lendloop.test",
      message: "Resend 422 for ada@lendloop.test",
    }),
  });

  expect(answer.body).toEqual({ recorded: true });
  expect(await failures(t)).toEqual([
    expect.objectContaining({
      workflow: "Mail for [email]",
      node: "Send to [email]",
      message: "Resend 422 for [email]",
    }),
  ]);
});

test("a report whose cut leaves half an emoji is stored with a replacement character, not refused", async () => {
  const { t } = await board();
  const cutInTwo = `${"x".repeat(499)}😀`;

  const answer = await call(t, FAILURES, {
    body: failureReport({ workflow: cutInTwo, node: cutInTwo, message: cutInTwo }),
  });

  expect(answer.status).toBe(200);
  expect(answer.body).toEqual({ recorded: true });
  const whole = `${"x".repeat(499)}�`;
  expect(await failures(t)).toEqual([
    expect.objectContaining({ workflow: whole, node: whole, message: whole }),
  ]);
});

// The two functions that record what n8n says are called by more than the endpoint (the operator can
// run them), so they do the cleaning themselves too.
test("the recorders hide an address and cut the text themselves, whoever calls them", async () => {
  const { t, ada, bob, toolId } = await board();
  const loanId = await addLoan(t, { toolId, ownerId: ada, borrowerId: bob });
  await addOutboxRow(t, {
    eventId: "evt-1",
    type: "approved",
    loanId,
    toolId,
    recipientId: bob,
  });

  await t.mutation(internal.automation.recordFailure, {
    executionId: "9",
    workflow: "  Mail for ada@lendloop.test ",
    node: "ada@lendloop.test",
    message: `Resend 422 for ada@lendloop.test${" z".repeat(400)}`,
  });
  await t.mutation(internal.automation.recordResult, {
    kind: "notification",
    eventId: "evt-1",
    outcome: "failed",
    error: " Resend 422 for ada@lendloop.test ",
  });

  const [failure] = await failures(t);
  expect(failure.workflow).toBe("Mail for [email]");
  expect(failure.node).toBe("[email]");
  expect(failure.message).toHaveLength(500);
  expect(failure.message.startsWith("Resend 422 for [email] z z")).toBe(true);
  expect((await events(t))[0].error).toBe("Resend 422 for [email]");
});

test.each([
  { what: "text that is not JSON", body: "not json" },
  { what: "an empty body", body: "" },
  { what: "an array", body: "[]" },
  { what: "no execution id", body: failureReport({ executionId: undefined }) },
  { what: "a blank execution id", body: failureReport({ executionId: " " }) },
  {
    what: "an execution id that is a number",
    body: failureReport({ executionId: 231 }),
  },
  { what: "no workflow", body: failureReport({ workflow: undefined }) },
  {
    what: "a workflow that is not text",
    body: failureReport({ workflow: ["a"] }),
  },
  { what: "no message", body: failureReport({ message: undefined }) },
  { what: "a blank message", body: failureReport({ message: "  " }) },
  { what: "a node that is not text", body: failureReport({ node: 4 }) },
])(
  "answers 400 to a failure report with $what, and writes nothing",
  async ({ body }) => {
    const { t } = await board();

    const answer = await call(t, FAILURES, { body });

    expect(answer.status).toBe(400);
    expect(answer.text).toBe('{"error":"bad request"}');
    expect(await written(t)).toEqual(NOTHING);
  },
);
