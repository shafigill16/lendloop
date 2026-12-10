import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  type MutationCtx,
} from "./_generated/server";
import { todayUtc } from "./lib/dates";
import {
  EMAIL_DAILY_CAP,
  MAX_ATTEMPTS,
  REQUEST_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  automationConfigured,
  buildNotification,
  countEmail,
  emailsSentOn,
  notificationsPaused,
  settingUrl,
  type NotificationPayload,
} from "./lib/notify";
import { isSecretConfigured, signedHeaders } from "./lib/signing";

// Sending the outbox to n8n. An event queues one row, and `deliver` makes one try at sending it:
// `claim` decides whether the row is to be sent at all, `postToN8n` sends it, signed, and
// `recordAttempt` writes down how it went and queues the next try. A failed try waits 1 minute, 5
// minutes, 30 minutes and then 2 hours, and the fifth gives up. Every try is a scheduled run of its
// own, so nothing sits waiting inside a function. Rows that were queued before the link to n8n was
// set up, and tries that were lost, are picked up again by `sweep`.

// The path of n8n's webhook for loan events, under the address in N8N_WEBHOOK_BASE_URL.
const LOAN_EVENT_PATH = "lendloop-loan-event";

// The address of one of n8n's webhooks: the address in N8N_WEBHOOK_BASE_URL, as `settingUrl` gives it
// (with no slash at the end), and the path, with one slash between them.
export function webhookUrl(baseUrl: string, path: string): string {
  return `${baseUrl}/${path}`;
}

// The sweep takes a row once the time of its next try, or of its queueing when it has had no try,
// is more than this long ago.
const SWEEP_AFTER_MS = 15 * 60_000;

// The most rows one run of the sweep puts back in the queue. The oldest go first.
const SWEEP_BATCH = 50;

// Schedules one try at sending a row, after `delayMs`. With the automation not set up it does
// nothing: the row waits as pending, and the sweep sends it once the automation is on.
export async function queueDelivery(
  ctx: MutationCtx,
  outboxId: Id<"outbox">,
  delayMs = 0,
): Promise<void> {
  if (!automationConfigured()) return;
  await ctx.scheduler.runAfter(delayMs, internal.outbox.deliver, { outboxId });
}

// What `claim` hands to the try that follows it.
type Claimed = { payload: NotificationPayload; url: string };

// Starts a try at sending a row. It returns what is to be sent, or null when nothing is to be sent
// now: the row is not waiting any more, the automation is not set up, or the row has been held,
// skipped or turned away by the day's limit, which leaves it that way. The day's allowance is of
// emails, not of tries: on an event's first try the email is checked against the limit and taken
// off the allowance, whatever becomes of the request, since one that timed out may still have been
// sent, and its retries do not spend the allowance again. Only `recordAttempt` counts the try
// itself, once it has an answer.
export const claim = internalMutation({
  args: { outboxId: v.id("outbox") },
  handler: async (ctx, { outboxId }): Promise<Claimed | null> => {
    const row = await ctx.db.get(outboxId);
    if (row === null || row.status !== "pending") return null;

    const baseUrl = settingUrl(process.env.N8N_WEBHOOK_BASE_URL);
    const appUrl = settingUrl(process.env.APP_URL);
    // Nothing is held, skipped or counted: a row that waits for the automation is still waiting.
    if (!automationConfigured() || baseUrl === undefined || appUrl === undefined) {
      return null;
    }

    if (await notificationsPaused(ctx)) {
      await ctx.db.patch(row._id, { status: "paused" });
      return null;
    }

    // The payload is made again for every try, so a change to the person's name or address since
    // the last one is what is sent. Someone who can no longer be written to ends the row.
    const built = await buildNotification(ctx, row, appUrl);
    if ("skip" in built) {
      await ctx.db.patch(row._id, { status: "skipped", skipReason: built.skip });
      return null;
    }

    const now = Date.now();
    // A retry has its place in the day already, from its first try, so it is neither turned away by
    // the limit nor counted again. An admin who sends a row again starts it from no attempts, and
    // it is counted again then.
    if (row.attempts === 0) {
      const today = todayUtc(now);
      if ((await emailsSentOn(ctx, today)) >= EMAIL_DAILY_CAP) {
        await ctx.db.patch(row._id, {
          status: "skipped",
          skipReason: "daily_limit",
        });
        return null;
      }
      await countEmail(ctx, today);
    }
    await ctx.db.patch(row._id, { lastAttemptAt: now });

    return {
      payload: built.payload,
      url: webhookUrl(baseUrl, LOAN_EVENT_PATH),
    };
  },
});

// How a request went. The error is one of a few fixed phrases, never anything n8n or the network
// said, since that can hold addresses and names.
type SendResult = { ok: true } | { ok: false; error: string };

// The one place the time limit on a request is made, so it is easy to swap. AbortSignal.timeout is
// the standard call, and the local Convex runtime has it (checked by running a request against an
// address that does not answer). If the hosted runtime turns out not to, replace the body with an
// AbortController that a timer aborts.
function requestSignal(): AbortSignal {
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

// What an error is called (TypeError, TimeoutError), when it has a name that is a plain one.
function errorName(error: unknown): string | undefined {
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? error.name
      : undefined;
  return typeof name === "string" && /^\w{1,40}$/.test(name) ? name : undefined;
}

function describeFailure(error: unknown): string {
  const name = errorName(error);
  // Running out of time is what the signal ends a request with. Convex's runtime calls that an
  // AbortError, where the standard says TimeoutError, so both count.
  return name === "TimeoutError" || name === "AbortError"
    ? "timeout"
    : "network error";
}

// What a request that failed leaves in the log, since the row keeps only one of the four short
// phrases: a fixed start, that phrase, and the name of the error when it was one that was thrown. That
// is what tells a refused connection from a timeout. It never holds the payload, the address it went
// to, or what the error said, since all of those can have names and addresses in them.
function logFailure(phrase: string, name?: string): void {
  console.warn(`n8n request failed: ${phrase}${name === undefined ? "" : ` (${name})`}`);
}

// Sends one payload to n8n, signed with the secret for requests in that direction, and says how it
// went: a 2xx answer is a success, any other is `HTTP <status>`, and a request that fails is
// `timeout` or `network error`. It does not throw. The answer's body is never read. A failure is
// also written to the log (`logFailure`). The payload is a notification, or the request to run the
// reminders now (see automation.ts): everything this app sends to n8n leaves this way.
export async function postToN8n(
  url: string,
  payload: object,
  secret: string | undefined,
): Promise<SendResult> {
  // The signing code signs with any text it is given, so a secret that is not set properly stops
  // the request here, before anything is made.
  if (!isSecretConfigured(secret)) return { ok: false, error: "not configured" };
  try {
    const body = JSON.stringify(payload);
    const signature = await signedHeaders(
      secret,
      { method: "POST", path: new URL(url).pathname, body },
      Date.now(),
    );
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signature },
      body,
      // A redirect is not followed: the body of a notification carries a name and an address, and is
      // for n8n alone. The 3xx answer comes back as it is, and reads as a failure like any other that
      // is not a 2xx.
      redirect: "manual",
      signal: requestSignal(),
    });
    if (response.ok) return { ok: true };
    const phrase = `HTTP ${response.status}`;
    logFailure(phrase);
    return { ok: false, error: phrase };
  } catch (error) {
    const phrase = describeFailure(error);
    logFailure(phrase, errorName(error));
    return { ok: false, error: phrase };
  }
}

// One try at sending a row: claim it, send it, write down how it went. The scheduled run that
// `queueDelivery` makes.
export const deliver = internalAction({
  args: { outboxId: v.id("outbox") },
  // The return type is written out because this action calls functions of its own module through
  // `internal`. Left to be worked out, TypeScript finds the type of each depends on the other.
  handler: async (ctx, { outboxId }): Promise<void> => {
    const claimed = await ctx.runMutation(internal.outbox.claim, { outboxId });
    if (claimed === null) return;
    const result = await postToN8n(
      claimed.url,
      claimed.payload,
      process.env.LENDLOOP_TO_N8N_SECRET,
    );
    await ctx.runMutation(internal.outbox.recordAttempt, { outboxId, ...result });
  },
});

// Writes down how a try went. A success ends the row as delivered. A failure leaves it pending
// with the error and the time of the next try, which it queues, unless it was the fifth, which
// ends the row as failed. A row that is not waiting any more takes no answer: another run settled
// it first, and a late failure must not undo a delivery or count one more try.
export const recordAttempt = internalMutation({
  args: {
    outboxId: v.id("outbox"),
    ok: v.boolean(),
    error: v.optional(v.string()),
  },
  handler: async (ctx, { outboxId, ok, error }): Promise<void> => {
    const row = await ctx.db.get(outboxId);
    if (row === null || row.status !== "pending") return;

    const now = Date.now();
    const attempts = row.attempts + 1;
    if (ok) {
      await ctx.db.patch(row._id, {
        attempts,
        status: "delivered",
        deliveredAt: now,
        nextAttemptAt: undefined,
      });
    } else if (attempts >= MAX_ATTEMPTS) {
      await ctx.db.patch(row._id, {
        attempts,
        status: "failed",
        lastError: error,
        nextAttemptAt: undefined,
      });
    } else {
      // The wait after the first failure is the first of the four, and so on.
      const wait = RETRY_DELAYS_MS[attempts - 1];
      await ctx.db.patch(row._id, {
        attempts,
        lastError: error,
        nextAttemptAt: now + wait,
      });
      await queueDelivery(ctx, row._id, wait);
    }
  },
});

// Puts rows that have been waiting too long back in the queue: rows queued before the automation
// was set up, and tries that were lost on the way. A row is waiting too long once its next try, or
// its queueing when it has had no try, is more than 15 minutes ago. It runs every 10 minutes (see
// crons.ts) and does nothing while the automation is not set up.
export const sweep = internalMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    if (!automationConfigured()) return;
    const overdueBefore = Date.now() - SWEEP_AFTER_MS;
    const waiting = ctx.db
      .query("outbox")
      .withIndex("by_status", (q) => q.eq("status", "pending"));
    let queued = 0;
    // Oldest first. A row that is not overdue yet is passed over, but it is still read, so the loop
    // goes on reading until it has found 50 rows that are overdue or has no more rows. It ends as
    // soon as the batch is full.
    for await (const row of waiting) {
      if ((row.nextAttemptAt ?? row._creationTime) >= overdueBefore) continue;
      await queueDelivery(ctx, row._id);
      queued++;
      if (queued === SWEEP_BATCH) break;
    }
  },
});

// Puts every held row back to pending and queues it. Shared by `release` and by the operator's
// resume, which flips the switch first. It reads every held row and schedules one delivery for each,
// all in this one mutation, and Convex lets a mutation schedule 1,000 functions. With more than that
// many rows on hold, resuming throws and releases none of them.
export async function releasePaused(ctx: MutationCtx): Promise<void> {
  const held = await ctx.db
    .query("outbox")
    .withIndex("by_status", (q) => q.eq("status", "paused"))
    .collect();
  for (const row of held) {
    await ctx.db.patch(row._id, { status: "pending" });
    await queueDelivery(ctx, row._id);
  }
}

// `releasePaused` as a function of its own, to run from the command line or the dashboard.
export const release = internalMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    await releasePaused(ctx);
  },
});
