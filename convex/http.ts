import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import type { Outcome } from "./automation";
import { isDateOnly, todayUtc } from "./lib/dates";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verify } from "./lib/signing";

// The three addresses n8n calls back on. They are open to the internet, so each one is behind
// `signed`, which checks the signature before anything else is looked at.
//
//   GET  /automation/overdue    the loans that are overdue and are due a reminder
//   POST /automation/results    how an email went: a notification or a reminder
//   POST /automation/failures   a run of an n8n workflow that failed

// The biggest request body taken, in bytes. n8n's are a few hundred, so this is only a limit on
// what a caller can make this app read.
const MAX_BODY_BYTES = 16 * 1024;

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const BAD_REQUEST = { error: "bad request" };

// Wraps a route so that it only runs for a request n8n has signed. The body is read once, as text,
// because the signature covers it exactly as sent. A body that is too big is refused before
// anything is done with it, and then the signature is checked against the secret for requests from
// n8n, the method, and the path with its query string. Whatever is wrong, the caller is told only
// that it is not allowed; the reason goes to the log, and nothing else does: not the secret, the
// signature or any of the body.
function signed(handle: (ctx: ActionCtx, body: string) => Promise<Response>) {
  return httpAction(async (ctx, request) => {
    const body = await request.text();
    if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) {
      return reply(413, { error: "payload too large" });
    }

    const url = new URL(request.url);
    const checked = await verify(
      process.env.N8N_TO_LENDLOOP_SECRET,
      {
        method: request.method,
        path: url.pathname + url.search,
        body,
        timestamp: request.headers.get(TIMESTAMP_HEADER),
        signature: request.headers.get(SIGNATURE_HEADER),
      },
      Date.now(),
    );
    if (!checked.ok) {
      console.warn(`signed request refused: ${checked.reason}`);
      return reply(401, { error: "unauthorized" });
    }
    return await handle(ctx, body);
  });
}

// ---- reading what n8n sends -------------------------------------------------------------

// The body as a JSON object, or null when it is not one: not JSON at all, or JSON of another kind.
function parseObject(body: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// Text with something in it, so a blank id cannot stand for anything.
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

// How an email went: a notification, found by its event, or a reminder, found by its loan and the
// day it is for. The error is the reason it failed, when it did.
type Result =
  | { kind: "notification"; eventId: string; outcome: Outcome; error?: string }
  | {
      kind: "reminder";
      loanId: string;
      date: string;
      outcome: Outcome;
      error?: string;
    };

const isOutcome = (value: unknown): value is Outcome =>
  value === "sent" || value === "failed";

// The result in a request body, or null when the body is neither kind of result, or a field is
// missing or the wrong kind. Fields that do not belong to the kind are left out, not refused.
function parseResult(body: string): Result | null {
  const fields = parseObject(body);
  if (fields === null) return null;
  const { kind, outcome, error } = fields;
  if (!isOutcome(outcome)) return null;
  if (error !== undefined && typeof error !== "string") return null;

  if (kind === "notification") {
    const { eventId } = fields;
    return isText(eventId) ? { kind, eventId, outcome, error } : null;
  }
  if (kind === "reminder") {
    const { loanId, date } = fields;
    return isText(loanId) && typeof date === "string" && isDateOnly(date)
      ? { kind, loanId, date, outcome, error }
      : null;
  }
  return null;
}

// A failed run of a workflow. The run, the workflow and what went wrong must be there; the node is
// a help to whoever reads it, and may be left out.
function parseFailure(body: string) {
  const fields = parseObject(body);
  if (fields === null) return null;
  const { executionId, workflow, node, message } = fields;
  if (!isText(executionId) || !isText(workflow) || !isText(message)) {
    return null;
  }
  if (node !== undefined && typeof node !== "string") return null;
  return { executionId, workflow, node, message };
}

// ---- the routes -------------------------------------------------------------------------

const http = httpRouter();

http.route({
  path: "/automation/overdue",
  method: "GET",
  handler: signed(async (ctx) => {
    const due = await ctx.runQuery(internal.automation.dueReminders, {
      today: todayUtc(Date.now()),
    });
    // Without the address of the app there is no link to put in a reminder.
    return due === null
      ? reply(503, { error: "not configured" })
      : reply(200, due);
  }),
});

http.route({
  path: "/automation/results",
  method: "POST",
  handler: signed(async (ctx, body) => {
    const result = parseResult(body);
    if (result === null) return reply(400, BAD_REQUEST);
    const recorded = await ctx.runMutation(
      internal.automation.recordResult,
      result,
    );
    return recorded === "not_found"
      ? reply(404, { error: "not found" })
      : reply(200, { recorded: recorded === "recorded" });
  }),
});

http.route({
  path: "/automation/failures",
  method: "POST",
  handler: signed(async (ctx, body) => {
    const failure = parseFailure(body);
    if (failure === null) return reply(400, BAD_REQUEST);
    const recorded = await ctx.runMutation(
      internal.automation.recordFailure,
      failure,
    );
    return reply(200, { recorded });
  }),
});

export default http;
