import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import crons from "./crons";
import { automationConfigured, emailsSentOn } from "./lib/notify";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verify } from "./lib/signing";
import { postToN8n, queueDelivery } from "./outbox";
import { initTest } from "./test.setup";
import { makeAdmin, signUp, type Tester } from "./test.helpers";

// Every test starts at noon UTC on 10 December 2026, with every clock frozen. Time moves only when
// a test moves it, and running the queued deliveries is what moves it: each one waits for its own
// time, so a retry that is due in two hours is run by moving the clock two hours.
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

// Sets the four settings. A test names the ones that differ, and `undefined` leaves one unset.
function configure(change: Partial<Record<SettingName, string | undefined>> = {}) {
  for (const [name, value] of Object.entries({ ...SETTINGS, ...change })) {
    vi.stubEnv(name, value);
  }
}

// None of the four set, whatever the machine running the tests has.
function unconfigure() {
  for (const name of Object.keys(SETTINGS)) vi.stubEnv(name, undefined);
}

// The one call that leaves for n8n: where to, and what with. Nothing real is ever contacted.
const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

// What n8n says back. The body is something a failure page might say, so a test can check that it
// is never kept.
const answer = (status: number, body: string | null = null) => async () =>
  new Response(body, { status });

// A failed request to n8n is written to the log (see `postToN8n`). It is kept out of the test output,
// and the tests that care what is logged look at it here.
const spyOnWarn = () => vi.spyOn(console, "warn").mockImplementation(() => {});
let warn: ReturnType<typeof spyOnWarn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  fetchMock.mockReset();
  fetchMock.mockImplementation(answer(200));
  vi.stubGlobal("fetch", fetchMock);
  warn = spyOnWarn();
  configure();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Real-looking addresses: the seed ones end in @example.com and are never emailed.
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
const ROOT = { subject: "user_root", name: "Root Admin" };

const DRILL = {
  name: "Cordless drill",
  category: "power-tools",
  condition: "good",
  description: "18V with two batteries.",
} as const;

// Ada lists a drill and Bob can borrow it. `owner` is who signs up as Ada, for the tests that need
// her address to be something else.
async function board(owner: Parameters<typeof signUp>[1] = ADA) {
  const t = initTest();
  const ada = await signUp(t, owner);
  const bob = await signUp(t, BOB);
  const toolId = await ada.as.mutation(api.tools.create, DRILL);
  return { t, ada, bob, toolId };
}

// Bob asks for the drill. Ada is the one who is told, so her email is the one that is sent.
const ask = (bob: Awaited<ReturnType<typeof board>>["bob"], toolId: Id<"tools">) =>
  bob.as.mutation(api.loans.request, {
    toolId,
    startDate: "2026-12-11",
    endDate: "2026-12-12",
  });

const outbox = (t: Tester) => t.run((ctx) => ctx.db.query("outbox").collect());

// The only row, for the tests that queue exactly one.
async function theRow(t: Tester): Promise<Doc<"outbox">> {
  const rows = await outbox(t);
  expect(rows).toHaveLength(1);
  return rows[0];
}

const scheduled = (t: Tester) =>
  t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());

const lastJob = async (t: Tester) => (await scheduled(t)).at(-1)!;

// The rows that have a delivery scheduled, in the order they were scheduled.
async function queuedRows(t: Tester): Promise<Id<"outbox">[]> {
  const jobs = await scheduled(t);
  return jobs
    .filter((job) => job.name.includes("deliver"))
    .map((job) => (job.args[0] as { outboxId: Id<"outbox"> }).outboxId);
}

// Runs every queued delivery, and every retry those queue, to the end.
const settle = (t: Tester) => t.finishAllScheduledFunctions(vi.runAllTimers);

// One step: moves the clock to the next thing that is due and waits for it to finish.
async function runNext(t: Tester) {
  vi.runOnlyPendingTimers();
  await t.finishInProgressScheduledFunctions();
}

// The body of the n-th request that left for n8n, as n8n would read it.
const sentBody = (call: number): Record<string, unknown> =>
  JSON.parse(String(fetchMock.mock.calls[call][1].body));

// A wait, to within a couple of milliseconds. convex-test turns a time into seconds and back, and
// moves its own commit clock on by a millisecond for some commits, so the clock does not stay
// exactly where a test left it.
function expectWait(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(2);
}

// ---- queueing ---------------------------------------------------------------------------

test("queues nothing while automation isn't configured", async () => {
  unconfigure();
  const { t, bob, toolId } = await board();

  await ask(bob, toolId);

  expect(automationConfigured()).toBe(false);
  expect(await scheduled(t)).toEqual([]);
  expect(await theRow(t)).toMatchObject({ status: "pending", attempts: 0 });
  await settle(t);
  expect(fetchMock).not.toHaveBeenCalled();
});

// Any one of the four missing or malformed switches the whole link off: nothing is queued, and a
// delivery that was queued before the change does not send either.
test.each<{
  what: string;
  change: Partial<Record<SettingName, string | undefined>>;
}>([
  {
    what: "the address of n8n is missing",
    change: { N8N_WEBHOOK_BASE_URL: undefined },
  },
  {
    what: "the address of n8n is blank",
    change: { N8N_WEBHOOK_BASE_URL: "  " },
  },
  // Without http:// or https:// in front it is not an address that can be sent to.
  {
    what: "the address of n8n has no scheme",
    change: { N8N_WEBHOOK_BASE_URL: "localhost:5678/webhook" },
  },
  {
    what: "the address of n8n has a scheme that is not http or https",
    change: { N8N_WEBHOOK_BASE_URL: "ftp://localhost/webhook" },
  },
  {
    what: "the address of n8n is only a scheme",
    change: { N8N_WEBHOOK_BASE_URL: "https://" },
  },
  { what: "the address of the app is missing", change: { APP_URL: undefined } },
  { what: "the address of the app has no scheme", change: { APP_URL: "localhost:3000" } },
  {
    what: "the secret for requests to n8n is missing",
    change: { LENDLOOP_TO_N8N_SECRET: undefined },
  },
  {
    what: "the secret for requests to n8n is too short",
    change: { LENDLOOP_TO_N8N_SECRET: "ab".repeat(31) },
  },
  {
    what: "the secret for requests to n8n is not lowercase hex",
    change: { LENDLOOP_TO_N8N_SECRET: "AB".repeat(32) },
  },
  {
    what: "the secret for requests from n8n is missing",
    change: { N8N_TO_LENDLOOP_SECRET: undefined },
  },
  {
    what: "the secret for requests from n8n is too short",
    change: { N8N_TO_LENDLOOP_SECRET: "cd".repeat(31) },
  },
])("nothing is queued or sent while $what", async ({ change }) => {
  configure(change);
  const { t, bob, toolId } = await board();

  await ask(bob, toolId);
  const row = await theRow(t);

  expect(automationConfigured()).toBe(false);
  expect(await scheduled(t)).toEqual([]);
  // A delivery that was already queued when a setting went missing does nothing either, and does
  // not use up an email of the day's allowance or an attempt.
  await t.action(internal.outbox.deliver, { outboxId: row._id });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await theRow(t)).toEqual(row);
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(0);
});

test("automation is configured when all four settings are set", () => {
  expect(automationConfigured()).toBe(true);
});

test("queueDelivery schedules a delivery after the wait it is given, and none when unconfigured", async () => {
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);
  const row = await theRow(t);
  const before = (await scheduled(t)).length;

  await t.run((ctx) => queueDelivery(ctx, row._id, 30 * MINUTE));

  const jobs = await scheduled(t);
  expect(jobs).toHaveLength(before + 1);
  const job = jobs[jobs.length - 1];
  expect(job.name).toContain("deliver");
  expect(job.args).toEqual([{ outboxId: row._id }]);
  expectWait(job.scheduledTime - Date.now(), 30 * MINUTE);

  unconfigure();
  await t.run((ctx) => queueDelivery(ctx, row._id));
  expect(await scheduled(t)).toHaveLength(before + 1);
});

// ---- delivering -------------------------------------------------------------------------

test("delivers a signed request", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const { t, bob, toolId } = await board();
  const loanId = await ask(bob, toolId);

  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("http://localhost:5678/webhook/lendloop-loan-event");
  expect(init.method).toBe("POST");
  const headers = init.headers as Record<string, string>;
  expect(headers["Content-Type"]).toBe("application/json");
  // Ten seconds, and no more, for n8n to answer.
  expect(timeout).toHaveBeenCalledWith(10_000);
  expect(init.signal).toBeInstanceOf(AbortSignal);
  // A redirect is never followed: the body carries a name and an address, and it is not for
  // anywhere but n8n. The redirect is then an answer like any other that is not a 2xx.
  expect(init.redirect).toBe("manual");

  // What the email needs, written out in full.
  const row = await theRow(t);
  const body = init.body as string;
  expect(JSON.parse(body)).toEqual({
    eventId: row.eventId,
    idempotencyKey: row.eventId,
    template: "loan_requested",
    toolName: "Cordless drill",
    startDate: "2026-12-11",
    endDate: "2026-12-12",
    recipient: { firstName: "Ada", email: "ada@lendloop.test" },
    otherFirstName: "Bob",
    link: `http://localhost:3000/loans/${loanId}`,
  });

  // The signature fits the request n8n received: the path it was sent to, the body, the time.
  const received = {
    method: "POST",
    path: "/webhook/lendloop-loan-event",
    body,
    timestamp: headers[TIMESTAMP_HEADER],
    signature: headers[SIGNATURE_HEADER],
  };
  expect(await verify(TO_N8N_SECRET, received, Date.now())).toEqual({
    ok: true,
  });
  expect(Math.abs(Number(received.timestamp) * 1000 - Date.now())).toBeLessThan(
    5000,
  );
  // And only that secret's: the one for requests the other way does not fit.
  expect(await verify(FROM_N8N_SECRET, received, Date.now())).toEqual({
    ok: false,
    reason: "mismatch",
  });
  // Nor does the same signature fit a changed body.
  expect(
    await verify(TO_N8N_SECRET, { ...received, body: `${body} ` }, Date.now()),
  ).toEqual({ ok: false, reason: "mismatch" });

  expect(row).toMatchObject({
    status: "delivered",
    attempts: 1,
    deliveredAt: expect.any(Number),
    lastAttemptAt: expect.any(Number),
  });
  expect(row.lastError).toBeUndefined();
  expect(row.nextAttemptAt).toBeUndefined();
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(1);
});

test("the address of n8n may end in a slash", async () => {
  configure({ N8N_WEBHOOK_BASE_URL: "http://localhost:5678/webhook/" });
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);

  await settle(t);

  expect(fetchMock.mock.calls[0][0]).toBe(
    "http://localhost:5678/webhook/lendloop-loan-event",
  );
  const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
  // The signed path is the one that was sent to, so the slash does not double up in it either.
  expect(
    await verify(
      TO_N8N_SECRET,
      {
        method: "POST",
        path: "/webhook/lendloop-loan-event",
        body: String(fetchMock.mock.calls[0][1].body),
        timestamp: headers[TIMESTAMP_HEADER],
        signature: headers[SIGNATURE_HEADER],
      },
      Date.now(),
    ),
  ).toEqual({ ok: true });
});

// A setting that is pasted into the dashboard can bring a space or a newline with it, and an address
// can end in more than one slash. All of those are taken off, for both addresses, so the request goes
// where it was meant to and the link in the email is the one that was meant.
const AS_WRITTEN = [
  { what: "two slashes at the end", pad: (url: string) => `${url}//` },
  { what: "a space and a newline after it", pad: (url: string) => `${url} \n` },
  { what: "a slash, then a newline", pad: (url: string) => `${url}/\n` },
  { what: "spaces and a newline round it", pad: (url: string) => `\n  ${url}/  ` },
];

test.each(AS_WRITTEN)("the address of n8n with $what is the same address", async ({ pad }) => {
  configure({ N8N_WEBHOOK_BASE_URL: pad("http://localhost:5678/webhook") });
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);

  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("http://localhost:5678/webhook/lendloop-loan-event");
  const headers = init.headers as Record<string, string>;
  expect(
    await verify(
      TO_N8N_SECRET,
      {
        method: "POST",
        path: "/webhook/lendloop-loan-event",
        body: String(init.body),
        timestamp: headers[TIMESTAMP_HEADER],
        signature: headers[SIGNATURE_HEADER],
      },
      Date.now(),
    ),
  ).toEqual({ ok: true });
  expect(await theRow(t)).toMatchObject({ status: "delivered" });
});

test.each(AS_WRITTEN)("the address of the app with $what makes the same link", async ({ pad }) => {
  configure({ APP_URL: pad("http://localhost:3000") });
  const { t, bob, toolId } = await board();
  const loanId = await ask(bob, toolId);

  await settle(t);

  expect(sentBody(0).link).toBe(`http://localhost:3000/loans/${loanId}`);
});

// Claiming is the start of an attempt: it takes the email off the day's allowance and stamps the
// time, but the attempt is only counted once it has finished, so a row never shows an attempt that
// has not been answered yet.
test("claim hands over the payload and address, counts the email, and leaves the attempt to recordAttempt", async () => {
  const { t, bob, toolId } = await board();
  const loanId = await ask(bob, toolId);
  const row = await theRow(t);

  const claimed = await t.mutation(internal.outbox.claim, { outboxId: row._id });

  expect(claimed).toEqual({
    url: "http://localhost:5678/webhook/lendloop-loan-event",
    payload: expect.objectContaining({
      eventId: row.eventId,
      template: "loan_requested",
      link: `http://localhost:3000/loans/${loanId}`,
    }),
  });
  expect(await theRow(t)).toMatchObject({
    status: "pending",
    attempts: 0,
    lastAttemptAt: expect.any(Number),
  });
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(1);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("an admin's takedown notice is sent to the owner, reason and all", async () => {
  const { t, toolId } = await board();
  const root = await signUp(t, ROOT);
  await makeAdmin(t, root.userId);

  await root.as.mutation(api.admin.removeListing, {
    toolId,
    reason: "Not a tool, a pet snake",
  });
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(sentBody(0)).toMatchObject({
    template: "listing_taken_down",
    reason: "Not a tool, a pet snake",
    recipient: { email: "ada@lendloop.test" },
  });
  expect(await theRow(t)).toMatchObject({ status: "delivered", attempts: 1 });
});

// ---- failing and trying again -----------------------------------------------------------

test("retries with backoff then fails", async () => {
  const { t, bob, toolId } = await board();
  // n8n is down, and says so with a body that mentions an address. The body is never kept.
  const sentAt: number[] = [];
  fetchMock.mockImplementation(async () => {
    sentAt.push(Date.now());
    return new Response("Maintenance, mail ada@lendloop.test", { status: 503 });
  });
  await ask(bob, toolId);

  // After each of the first four failures: 1 minute, 5, 30 and 120 minutes until the next try.
  const waits = [1, 5, 30, 120].map((minutes) => minutes * MINUTE);
  for (const [index, wait] of waits.entries()) {
    await runNext(t);

    const row = await theRow(t);
    expect(row).toMatchObject({
      status: "pending",
      attempts: index + 1,
      lastError: "HTTP 503",
    });
    expectWait(row.nextAttemptAt! - row.lastAttemptAt!, wait);
    // The next try is queued for the time the row says, not only written down.
    expect(await queuedRows(t)).toHaveLength(index + 2);
    expectWait((await lastJob(t)).scheduledTime, row.nextAttemptAt!);
    expect(fetchMock).toHaveBeenCalledTimes(index + 1);
  }

  // The fifth failure gives up.
  await runNext(t);
  const row = await theRow(t);
  expect(row).toMatchObject({
    status: "failed",
    attempts: 5,
    lastError: "HTTP 503",
  });
  expect(row.nextAttemptAt).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(5);
  expect(JSON.stringify(row)).not.toContain("Maintenance");

  // Nothing is left to send, and nothing more is.
  await settle(t);
  expect(fetchMock).toHaveBeenCalledTimes(5);
  expect(await theRow(t)).toEqual(row);

  // The waits were really waited, not only recorded.
  expect(sentAt).toHaveLength(5);
  waits.forEach((wait, index) =>
    expectWait(sentAt[index + 1] - sentAt[index], wait),
  );
});

test("a retry that works delivers the row, with every attempt counted", async () => {
  const { t, bob, toolId } = await board();
  fetchMock.mockImplementationOnce(answer(500));
  await ask(bob, toolId);

  await runNext(t);
  expect(await theRow(t)).toMatchObject({
    status: "pending",
    attempts: 1,
    lastError: "HTTP 500",
  });
  await runNext(t);

  const row = await theRow(t);
  expect(row).toMatchObject({ status: "delivered", attempts: 2 });
  // The wait for a try that is no longer needed is not left on the row.
  expect(row.nextAttemptAt).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  // The same event both times, so n8n and the email service can recognise the second as a repeat.
  expect(sentBody(0)).toEqual(sentBody(1));
});

// A 2xx answer is a success, whichever one, and anything else is a failure, a redirect included.
// 307 and 308 are the redirects that would send the body again to wherever they point.
test.each([
  { status: 200, ok: true },
  { status: 202, ok: true },
  { status: 204, ok: true },
  { status: 301, ok: false },
  { status: 307, ok: false },
  { status: 308, ok: false },
  { status: 400, ok: false },
  { status: 401, ok: false },
  { status: 404, ok: false },
  { status: 429, ok: false },
  { status: 500, ok: false },
])("an answer of $status is a success: $ok", async ({ status, ok }) => {
  fetchMock.mockImplementation(answer(status));
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);

  await runNext(t);

  expect(await theRow(t)).toMatchObject(
    ok
      ? { status: "delivered", attempts: 1 }
      : { status: "pending", attempts: 1, lastError: `HTTP ${status}` },
  );
});

test("a timeout and a refused connection read as `timeout` and `network error`", async () => {
  const { t, bob, toolId } = await board();
  fetchMock
    .mockRejectedValueOnce(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    )
    .mockRejectedValueOnce(
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5678"), {
          code: "ECONNREFUSED",
        }),
      }),
    );
  await ask(bob, toolId);

  await runNext(t);
  expect(await theRow(t)).toMatchObject({
    status: "pending",
    attempts: 1,
    lastError: "timeout",
  });

  await runNext(t);
  const row = await theRow(t);
  expect(row).toMatchObject({
    status: "pending",
    attempts: 2,
    lastError: "network error",
  });
  // What went wrong underneath is not kept: it can hold addresses and ports.
  expect(JSON.stringify(row)).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/);
});

test.each([
  {
    what: "an abort",
    fails: () => new DOMException("This operation was aborted", "AbortError"),
    error: "timeout",
  },
  { what: "an ordinary error", fails: () => new Error("boom"), error: "network error" },
  { what: "something that is not an error", fails: () => "boom", error: "network error" },
  { what: "nothing", fails: () => undefined, error: "network error" },
])("a request that fails with $what reads as $error", async ({ fails, error }) => {
  fetchMock.mockImplementation(() => Promise.reject(fails()));
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);

  await runNext(t);

  expect(await theRow(t)).toMatchObject({ lastError: error, attempts: 1 });
});

// The row keeps one of four short phrases for a request that failed, so the log says which kind it
// was and what the error was called: that is what tells a refused connection from a timeout, or an
// address that is not an address. It holds nothing of what was sent, the address it went to, or what
// the error said, all of which can have names and addresses in them.
test.each([
  {
    what: "an answer of 503",
    fails: undefined,
    logged: "n8n request failed: HTTP 503",
  },
  {
    what: "a timeout",
    fails: () =>
      new DOMException("Timed out talking to ada@lendloop.test", "TimeoutError"),
    logged: "n8n request failed: timeout (TimeoutError)",
  },
  {
    what: "a refused connection",
    fails: () =>
      Object.assign(new TypeError("fetch failed for ada@lendloop.test"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5678"), {
          code: "ECONNREFUSED",
        }),
      }),
    logged: "n8n request failed: network error (TypeError)",
  },
  {
    what: "something that is not an error",
    fails: () => "boom ada@lendloop.test",
    logged: "n8n request failed: network error",
  },
  {
    // A name is only kept when it is a plain name, so a text that was put there cannot get out.
    what: "an error whose name is a text",
    fails: () =>
      Object.assign(new Error("boom"), { name: "Cordless drill for ada@lendloop.test" }),
    logged: "n8n request failed: network error",
  },
])("a request that fails with $what is logged as `$logged`, and as nothing more", async ({ fails, logged }) => {
  if (fails === undefined) {
    fetchMock.mockImplementation(answer(503, "Maintenance, mail ada@lendloop.test"));
  } else {
    fetchMock.mockImplementation(() => Promise.reject(fails()));
  }
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);
  const row = await theRow(t);

  await runNext(t);

  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(logged);
  const everything = JSON.stringify(warn.mock.calls);
  for (const hidden of [
    "ada@lendloop.test",
    "Cordless drill",
    row.eventId,
    "localhost",
    "5678",
    "lendloop-loan-event",
    "ECONNREFUSED",
    "127.0.0.1",
    "Maintenance",
    TO_N8N_SECRET,
    FROM_N8N_SECRET,
  ]) {
    expect(everything).not.toContain(hidden);
  }
});

test("a request that works is not logged", async () => {
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);

  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
});

test("an address that is not an address is a network error, logged by the name of the error, and nothing is sent", async () => {
  const payload = {
    eventId: "e1",
    idempotencyKey: "e1",
    template: "loan_requested",
    toolName: "Cordless drill",
    recipient: { firstName: "Ada", email: "ada@lendloop.test" },
    link: "http://localhost:3000/me/listings",
  } as const;

  expect(await postToN8n("not an address", payload, TO_N8N_SECRET)).toEqual({
    ok: false,
    error: "network error",
  });

  expect(fetchMock).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledExactlyOnceWith("n8n request failed: network error (TypeError)");
});

// A secret that is not 64 lowercase hex digits is no key at all: it is never used to sign, and
// nothing leaves.
test.each([undefined, "", "ab".repeat(31), "AB".repeat(32), `${"ab".repeat(31)}zz`])(
  "postToN8n sends nothing without a well-formed secret: %j",
  async (secret) => {
    const payload = {
      eventId: "e1",
      idempotencyKey: "e1",
      template: "loan_requested",
      toolName: "Cordless drill",
      recipient: { firstName: "Ada", email: "ada@lendloop.test" },
      link: "http://localhost:3000/me/listings",
    } as const;

    expect(
      await postToN8n(
        "http://localhost:5678/webhook/lendloop-loan-event",
        payload,
        secret,
      ),
    ).toEqual({ ok: false, error: "not configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

// ---- the day's allowance and who is emailed ---------------------------------------------

test.each([
  { what: "a seed address", email: "ada@example.com", reason: "seed_user" },
  { what: "no address", email: undefined, reason: "no_email" },
] as const)("seed and missing addresses are skipped without a request: $what", async ({ email, reason }) => {
  const { t, bob, toolId } = await board({
    subject: ADA.subject,
    name: ADA.name,
    givenName: ADA.givenName,
    email,
  });
  await ask(bob, toolId);

  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await theRow(t)).toMatchObject({
    status: "skipped",
    skipReason: reason,
    attempts: 0,
  });
  // Nobody was written to, so nothing is taken off the day's allowance.
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(0);
});

// The address is read again for every try, so one that stops being something an email can go to
// between two tries ends the row there instead of leaving it to be sent again and again.
test("a recipient who can no longer be written to is skipped on a retry too", async () => {
  const { t, ada, bob, toolId } = await board();
  fetchMock.mockImplementation(answer(503));
  await ask(bob, toolId);
  await runNext(t);
  expect(await theRow(t)).toMatchObject({ status: "pending", attempts: 1 });
  await t.run((ctx) => ctx.db.patch(ada.userId, { email: "ada@example.com" }));

  await runNext(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await theRow(t)).toMatchObject({
    status: "skipped",
    skipReason: "seed_user",
    attempts: 1,
  });
});

test("the 81st email of the day is skipped", async () => {
  const { t, bob, toolId } = await board();
  await t.run((ctx) => ctx.db.insert("emailDays", { day: TODAY, count: 80 }));
  await ask(bob, toolId);

  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await theRow(t)).toMatchObject({
    status: "skipped",
    skipReason: "daily_limit",
    attempts: 0,
  });
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(80);
});

test("the 80th email of the day still goes", async () => {
  const { t, bob, toolId } = await board();
  await t.run((ctx) => ctx.db.insert("emailDays", { day: TODAY, count: 79 }));
  await ask(bob, toolId);

  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await theRow(t)).toMatchObject({ status: "delivered" });
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(80);
});

test("only the day's own emails count towards its allowance", async () => {
  const { t, bob, toolId } = await board();
  await t.run((ctx) =>
    ctx.db.insert("emailDays", { day: "2026-12-09", count: 80 }),
  );
  await ask(bob, toolId);

  await settle(t);

  expect(await theRow(t)).toMatchObject({ status: "delivered" });
  expect(await t.run((ctx) => emailsSentOn(ctx, "2026-12-09"))).toBe(80);
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(1);
});

// The allowance is of emails, not of tries. An event is counted once, when its first try starts, and
// its retries do not spend the day again, so n8n being down for an afternoon does not use up the
// day's emails on a handful of events.
test("an event takes one off the day's allowance however many tries it needs", async () => {
  const { t, bob, toolId } = await board();
  fetchMock.mockImplementation(answer(503));
  await ask(bob, toolId);

  await runNext(t);
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(1);

  // The other four tries, to the end.
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(5);
  expect(await theRow(t)).toMatchObject({ status: "failed", attempts: 5 });
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(1);
});

test("a second event still goes while the first one's retries are running, with 79 counted", async () => {
  const { t, ada, bob, toolId } = await board();
  // 78 sent already, so the first event's first try makes 79.
  await t.run((ctx) => ctx.db.insert("emailDays", { day: TODAY, count: 78 }));
  // n8n turns away the request to Ada, the first event, and takes the approval to Bob, the second.
  fetchMock.mockImplementation(async (_url, init) =>
    JSON.parse(String(init.body)).template === "loan_requested"
      ? new Response(null, { status: 503 })
      : new Response(null, { status: 200 }),
  );
  const loanId = await ask(bob, toolId);
  await runNext(t);
  await runNext(t);
  // Two tries of the one event: 79, not 80.
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(79);

  await ada.as.mutation(api.loans.approve, { loanId });
  await settle(t);

  const [first, second] = await outbox(t);
  expect(first).toMatchObject({
    type: "requested",
    status: "failed",
    attempts: 5,
  });
  expect(second).toMatchObject({
    type: "approved",
    status: "delivered",
    attempts: 1,
  });
  expect(fetchMock).toHaveBeenCalledTimes(6);
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(80);
});

test("a retry is not turned away by the day's limit, and is not counted again", async () => {
  const { t, bob, toolId } = await board();
  // 79 sent already, so the event's first try makes 80 and the day's allowance is used up.
  await t.run((ctx) => ctx.db.insert("emailDays", { day: TODAY, count: 79 }));
  fetchMock.mockImplementationOnce(answer(503));
  await ask(bob, toolId);
  await runNext(t);
  expect(await theRow(t)).toMatchObject({ status: "pending", attempts: 1 });
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(80);

  await runNext(t);

  // The event had its place, so its retry goes out all the same.
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(await theRow(t)).toMatchObject({ status: "delivered", attempts: 2 });
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(80);
});

// ---- the pause switch -------------------------------------------------------------------

test("paused holds rows and resume sends them", async () => {
  const { t, bob, toolId } = await board();
  await t.mutation(internal.operator.pauseNotifications, {});

  await ask(bob, toolId);
  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await theRow(t)).toMatchObject({ status: "paused", attempts: 0 });
  // Held rows are not counted against the day, nor tried.
  expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(0);

  await t.mutation(internal.operator.resumeNotifications, {});
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await theRow(t)).toMatchObject({ status: "delivered", attempts: 1 });
});

test("a retry that falls due while paused is held, and goes out on resume", async () => {
  const { t, bob, toolId } = await board();
  fetchMock.mockImplementationOnce(answer(503));
  await ask(bob, toolId);
  await runNext(t);
  expect(await theRow(t)).toMatchObject({ status: "pending", attempts: 1 });

  await t.mutation(internal.operator.pauseNotifications, {});
  await runNext(t);
  expect(await theRow(t)).toMatchObject({ status: "paused", attempts: 1 });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await t.mutation(internal.operator.resumeNotifications, {});
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(await theRow(t)).toMatchObject({ status: "delivered", attempts: 2 });
});

test("release puts every held row back and sends it", async () => {
  const { t, ada, bob, toolId } = await board();
  await t.mutation(internal.operator.pauseNotifications, {});
  const loanId = await ask(bob, toolId);
  await ada.as.mutation(api.loans.approve, { loanId });
  await settle(t);
  expect((await outbox(t)).map((row) => row.status)).toEqual([
    "paused",
    "paused",
  ]);

  // The switch is flipped off first, as resume does: release does not flip it.
  await t.run(async (ctx) => {
    const settings = await ctx.db.query("automationSettings").unique();
    if (settings !== null) {
      await ctx.db.patch(settings._id, { notificationsPaused: false });
    }
  });
  await t.mutation(internal.outbox.release, {});
  expect((await outbox(t)).map((row) => row.status)).toEqual([
    "pending",
    "pending",
  ]);
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect((await outbox(t)).map((row) => row.status)).toEqual([
    "delivered",
    "delivered",
  ]);
});

test("release leaves every row that is not held alone", async () => {
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);
  await settle(t);
  const delivered = await theRow(t);
  fetchMock.mockClear();

  await t.mutation(internal.outbox.release, {});
  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await theRow(t)).toEqual(delivered);
});

// ---- the sweep --------------------------------------------------------------------------

test("sweep re-sends rows queued before automation was configured", async () => {
  unconfigure();
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);
  expect(await scheduled(t)).toEqual([]);

  configure();
  vi.advanceTimersByTime(16 * MINUTE);
  await t.mutation(internal.outbox.sweep, {});
  await settle(t);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await theRow(t)).toMatchObject({ status: "delivered", attempts: 1 });
});

test("sweep does nothing while automation isn't configured", async () => {
  unconfigure();
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);
  vi.advanceTimersByTime(16 * MINUTE);

  await t.mutation(internal.outbox.sweep, {});

  expect(await scheduled(t)).toEqual([]);
  expect(await theRow(t)).toMatchObject({ status: "pending", attempts: 0 });
});

// What the sweep takes: rows that are pending and have been for more than 15 minutes, counted from
// the time of the next try when there is one, and from when they were queued when there is not.
test("sweep takes only the pending rows that are more than 15 minutes overdue", async () => {
  const { t, bob, toolId } = await board();
  const start = Date.now();
  const row = (fields: Partial<Doc<"outbox">>) =>
    t.run((ctx) =>
      ctx.db.insert("outbox", {
        eventId: crypto.randomUUID(),
        type: "approved",
        toolId,
        recipientId: bob.userId,
        status: "pending",
        attempts: 0,
        ...fields,
      }),
    );
  // Queued 20 minutes before the sweep, and never tried.
  const neverTried = await row({});
  // Retry due in an hour: it has been waiting 20 minutes, but not overdue.
  const waitingForRetry = await row({
    attempts: 2,
    nextAttemptAt: start + 60 * MINUTE,
  });
  // Retry that fell due 16 minutes before the sweep and never ran.
  const lostRetry = await row({ attempts: 1, nextAttemptAt: start + 4 * MINUTE });
  // Already sent.
  const delivered = await row({ status: "delivered", attempts: 1 });
  const failed = await row({ status: "failed", attempts: 5 });
  const held = await row({ status: "paused" });
  vi.advanceTimersByTime(6 * MINUTE);
  // Queued 14 minutes before the sweep: nearly, but not yet, overdue.
  const recent = await row({});
  vi.advanceTimersByTime(14 * MINUTE);

  await t.mutation(internal.outbox.sweep, {});

  // Only those two, and nothing is tried yet: the sweep only puts them back in the queue.
  expect(await queuedRows(t)).toEqual([neverTried, lostRetry]);
  expect([waitingForRetry, delivered, failed, held, recent]).toHaveLength(5);
});

test("sweep queues at most 50 rows in a run, the oldest first", async () => {
  const { t, bob, toolId } = await board();
  const ids: Id<"outbox">[] = [];
  for (let i = 0; i < 60; i++) {
    ids.push(
      await t.run((ctx) =>
        ctx.db.insert("outbox", {
          eventId: `event-${i}`,
          type: "approved",
          toolId,
          recipientId: bob.userId,
          status: "pending",
          attempts: 0,
        }),
      ),
    );
  }
  vi.advanceTimersByTime(16 * MINUTE);

  await t.mutation(internal.outbox.sweep, {});

  expect(await queuedRows(t)).toEqual(ids.slice(0, 50));
});

test("the sweep is scheduled to run every 10 minutes", () => {
  expect(Object.values(crons.crons)).toMatchObject([
    {
      name: expect.stringContaining("outbox"),
      schedule: { type: "interval", minutes: 10 },
    },
  ]);
  expect(Object.values(crons.crons)[0].name).toContain("sweep");
});

// ---- rows that are not waiting ----------------------------------------------------------

test.each(["delivered", "failed", "skipped", "paused"] as const)(
  "a row that is no longer pending is left alone: %s",
  async (status) => {
    const { t, bob, toolId } = await board();
    await ask(bob, toolId);
    // The delivery is already queued when something else settles the row.
    const id = (await theRow(t))._id;
    await t.run((ctx) => ctx.db.patch(id, { status }));
    const settled = await theRow(t);

    await settle(t);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await theRow(t)).toEqual(settled);
    expect(await t.mutation(internal.outbox.claim, { outboxId: id })).toBeNull();
    expect(await theRow(t)).toEqual(settled);
    expect(await t.run((ctx) => emailsSentOn(ctx, TODAY))).toBe(0);
  },
);

test("a delivery for a row that has been deleted does nothing", async () => {
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);
  const id = (await theRow(t))._id;
  await t.run((ctx) => ctx.db.delete(id));

  await settle(t);

  expect(fetchMock).not.toHaveBeenCalled();
  // The scheduled run finished, rather than failing on a row that is not there.
  expect((await scheduled(t)).map((job) => job.state.kind)).toEqual(["success"]);
});

test("an answer for a row that is no longer pending is not recorded", async () => {
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);
  await settle(t);
  const delivered = await theRow(t);
  expect(delivered.status).toBe("delivered");

  // A second run that was in flight at the same time comes back with a failure: it must not undo
  // the delivery or count another attempt.
  await t.mutation(internal.outbox.recordAttempt, {
    outboxId: delivered._id,
    ok: false,
    error: "timeout",
  });

  expect(await theRow(t)).toEqual(delivered);
  expect(await scheduled(t)).toHaveLength(1);
});

test("a failure after the attempts are used up fails the row, whatever the count", async () => {
  const { t, bob, toolId } = await board();
  await ask(bob, toolId);
  const id = (await theRow(t))._id;
  await t.run((ctx) => ctx.db.patch(id, { attempts: 7 }));

  await t.mutation(internal.outbox.recordAttempt, {
    outboxId: id,
    ok: false,
    error: "timeout",
  });

  expect(await theRow(t)).toMatchObject({ status: "failed", attempts: 8 });
});
