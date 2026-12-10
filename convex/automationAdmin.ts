import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { writeAudit } from "./lib/audit";
import { AWAITING_REPORT_MS } from "./lib/constants";
import { todayUtc } from "./lib/dates";
import { fail } from "./lib/errors";
import { adminMutation, adminQuery, userQuery } from "./lib/functions";
import { enforceLimit } from "./lib/limits";
import {
  EMAIL_DAILY_CAP,
  automationConfigured,
  emailsSentOn,
  notificationKey,
  notificationsPaused,
} from "./lib/notify";
import {
  EMAIL_LABELS,
  timelineEntries,
  type TimelineEntry,
} from "./lib/timeline";
import { canSeeLoan } from "./loans";
import { queueDelivery } from "./outbox";

// What people and admins see of the automation, and the two controls an admin has: the emails of a
// loan, the health of the link to n8n, sending an email again, and running the reminders now. What
// n8n itself calls back on is in automation.ts, behind the signed endpoints in http.ts.

// ---- the emails of a loan ---------------------------------------------------------------

// The emails of one loan as lines for its page, newest first. For the two people on the loan and for
// an admin: anyone else gets null, the same as for a loan that does not exist, so the answer says
// nothing about which ids are real. The lines hold a first name and nothing else about a person.
export const timeline = userQuery({
  args: { loanId: v.id("loans") },
  handler: async (ctx, { loanId }): Promise<TimelineEntry[] | null> => {
    const loan = await ctx.db.get(loanId);
    if (loan === null || !canSeeLoan(loan, ctx.user)) return null;

    const [rows, events] = await Promise.all([
      ctx.db
        .query("outbox")
        .withIndex("by_loan", (q) => q.eq("loanId", loanId))
        .collect(),
      ctx.db
        .query("automationEvents")
        .withIndex("by_loan", (q) => q.eq("loanId", loanId))
        .collect(),
    ]);

    // The first name of each person an email was for.
    const people = new Set<Id<"users">>([
      ...rows.map((row) => row.recipientId),
      ...events.flatMap((record) =>
        record.recipientId === undefined ? [] : [record.recipientId],
      ),
    ]);
    const names: Record<Id<"users">, string> = {};
    await Promise.all(
      [...people].map(async (id) => {
        const person = await ctx.db.get(id);
        if (person !== null) names[id] = person.firstName;
      }),
    );
    return timelineEntries(rows, events, names);
  },
});

// ---- the health of the automation -------------------------------------------------------

// An email an admin can send again, as the list of problems shows it: the kind of email and the
// listing it was about, how many tries it had, and why it stopped.
export type FailedEmail = {
  outboxId: Id<"outbox">;
  // When it was last tried, or when it was queued if it never was, in milliseconds.
  at: number;
  label: string;
  toolName: string;
  attempts: number;
  lastError: string;
};

// A run of an n8n workflow that failed, as the admin sees it.
export type WorkflowError = {
  id: Id<"automationFailures">;
  at: number;
  workflow: string;
  node?: string;
  message: string;
};

export type AutomationHealth = {
  // All four settings that switch the link to n8n on are in place.
  configured: boolean;
  // An admin is holding every notification.
  paused: boolean;
  emailsToday: number;
  emailCap: number;
  // How many outbox rows are in each status.
  counts: Record<Doc<"outbox">["status"], number>;
  // How many emails were handed to n8n at least 15 minutes ago (AWAITING_REPORT_MS) and have had no
  // report back, sent or failed. n8n takes a request and reports later, so these are the emails it
  // may have taken and lost: nothing else would show them.
  awaitingReport: number;
  // The newest emails an admin can send again, of the three kinds `canSendAgain` allows.
  failed: FailedEmail[];
  errors: WorkflowError[];
  // When the newest overdue reminder was recorded, as sent or as failed.
  lastReminderAt: number | null;
};

// How many emails and failed runs the lists show.
const LIST_SIZE = 20;

// What the list says when n8n gave no reason for an email it could not send.
const NO_REASON = "no reason given";

// What the list says for an email the day's limit turned away. It is the one reason that is not a
// failure of the link, but an admin sends such an email again all the same.
const LIMIT_REASON = "daily limit reached";

// When an email was last tried, or queued if it never was.
const lastActivity = (row: Doc<"outbox">) =>
  row.lastAttemptAt ?? row._creationTime;

// The listing an email was about, or the words the app's own pages use for one that is gone. Rows
// queued before they carried a tool are read through their loan.
async function toolNameOf(ctx: QueryCtx, row: Doc<"outbox">): Promise<string> {
  const loan = row.loanId === undefined ? null : await ctx.db.get(row.loanId);
  const toolId = row.toolId ?? loan?.toolId;
  const tool = toolId === undefined ? null : await ctx.db.get(toolId);
  return tool?.name ?? "Removed listing";
}

// The emails that were handed to n8n and that n8n then reported it could not send, with the error it
// gave. Only a delivered row counts: one that is waiting is still being tried, so a failure on file
// for it is not the last word on the email.
async function emailsN8nCouldNotSend(
  ctx: QueryCtx,
): Promise<Array<{ row: Doc<"outbox">; error: string }>> {
  const reports = await ctx.db
    .query("automationEvents")
    .withIndex("by_kind", (q) => q.eq("kind", "notification"))
    .filter((q) => q.eq(q.field("outcome"), "failed"))
    .collect();
  const found = await Promise.all(
    reports.map(async (report) => ({
      row: report.outboxId === undefined ? null : await ctx.db.get(report.outboxId),
      error: report.error ?? NO_REASON,
    })),
  );
  return found.flatMap(({ row, error }) =>
    row !== null && row.status === "delivered" ? [{ row, error }] : [],
  );
}

// What an admin sees of the automation: whether it is on, how much it has done today, how many rows
// are in each status, how many emails n8n has had for a while with no report back, the newest emails
// to send again, the newest failed runs of the n8n workflows, and when a reminder was last recorded.
// No address, surname or id of a person is in it.
export const health = adminQuery({
  args: {},
  handler: async (ctx): Promise<AutomationHealth> => {
    const rowsIn = (status: Doc<"outbox">["status"]) =>
      ctx.db
        .query("outbox")
        .withIndex("by_status", (q) => q.eq("status", status))
        .collect();
    const [pending, delivered, failed, held, skipped] = await Promise.all([
      rowsIn("pending"),
      rowsIn("delivered"),
      rowsIn("failed"),
      rowsIn("paused"),
      rowsIn("skipped"),
    ]);

    // Every email an admin can send again, newest first.
    const problems = [
      ...failed.map((row) => ({ row, error: row.lastError ?? NO_REASON })),
      ...skipped
        .filter((row) => row.skipReason === "daily_limit")
        .map((row) => ({ row, error: LIMIT_REASON })),
      ...(await emailsN8nCouldNotSend(ctx)),
    ]
      .sort((a, b) => lastActivity(b.row) - lastActivity(a.row))
      .slice(0, LIST_SIZE);
    const failedEmails = await Promise.all(
      problems.map(
        async ({ row, error }): Promise<FailedEmail> => ({
          outboxId: row._id,
          at: lastActivity(row),
          label: EMAIL_LABELS[row.type],
          toolName: await toolNameOf(ctx, row),
          attempts: row.attempts,
          lastError: error,
        }),
      ),
    );

    // The delivered rows are already read, so this adds no read. A row with no time of delivery cannot
    // be told the age of, and is left out.
    const now = Date.now();
    const awaitingReport = delivered.filter(
      (row) =>
        row.reportedAt === undefined &&
        row.deliveredAt !== undefined &&
        now - row.deliveredAt >= AWAITING_REPORT_MS,
    ).length;

    const [runs, lastReminder, emailsToday, paused] = await Promise.all([
      ctx.db.query("automationFailures").order("desc").take(LIST_SIZE),
      ctx.db
        .query("automationEvents")
        .withIndex("by_kind", (q) => q.eq("kind", "reminder"))
        .order("desc")
        .first(),
      emailsSentOn(ctx, todayUtc(Date.now())),
      notificationsPaused(ctx),
    ]);
    return {
      configured: automationConfigured(),
      paused,
      emailsToday,
      emailCap: EMAIL_DAILY_CAP,
      counts: {
        pending: pending.length,
        delivered: delivered.length,
        failed: failed.length,
        paused: held.length,
        skipped: skipped.length,
      },
      awaitingReport,
      failed: failedEmails,
      errors: runs.map((run) => ({
        id: run._id,
        at: run._creationTime,
        workflow: run.workflow,
        node: run.node,
        message: run.message,
      })),
      lastReminderAt: lastReminder?._creationTime ?? null,
    };
  },
});

// ---- sending an email again -------------------------------------------------------------

// What n8n reported about the email of a row: the one record there is to an email, or null when it
// has not reported.
function resultOf(
  ctx: QueryCtx,
  row: Doc<"outbox">,
): Promise<Doc<"automationEvents"> | null> {
  return ctx.db
    .query("automationEvents")
    .withIndex("by_key", (q) => q.eq("key", notificationKey(row.eventId)))
    .unique();
}

// Whether an admin can send a row again, given what n8n reported about its email. Three kinds can
// be: one that failed every try, one that the day's limit turned away, and one that was handed to
// n8n and that n8n then could not send. Any other is waiting, on its way, fine, or was left unsent
// for a reason that sending it again would not change: a demo account, or no address.
function canSendAgain(
  row: Doc<"outbox">,
  result: Doc<"automationEvents"> | null,
): boolean {
  switch (row.status) {
    case "failed":
      return true;
    case "skipped":
      return row.skipReason === "daily_limit";
    case "delivered":
      return result?.outcome === "failed";
    default:
      return false;
  }
}

// What the audit log files an email under: the loan it is about, or for the notice that a listing
// was taken down, which has no loan, the listing.
function auditTarget(row: Doc<"outbox">) {
  return row.loanId !== undefined
    ? ({ targetType: "loan", targetId: row.loanId } as const)
    : ({ targetType: "tool", targetId: row.toolId ?? row._id } as const);
}

// Sends an email again: puts its row back to pending with no tries, and queues it. It starts again
// from nothing, so it is counted against the day's emails again when it is claimed, and it can be
// turned away by the day's limit again. The error it had goes, and `retries` counts the times it
// has been sent again, which is what makes the email service treat each as a send of its own. The
// time of the next try is now, so the sweep does not take the row up as lost until it has had its
// 15 minutes like any other. The failure n8n reported for the earlier try goes too: n8n takes the
// new request at once, so the row is delivered again within a moment, and a failure still on file
// would read as the new try's, and list the email for an admin to send a third time, until n8n
// reports. The mark that n8n reported on the row goes with it, so the new send is awaited like any
// other. n8n's report of the new try is then a record of its own. An email that n8n has reported as
// sent is a CONFLICT whatever its row says, since n8n can be slow: this app gives up on its answer,
// the row fails, and n8n sends the email anyway. Sending it again would be a second real email. So is
// an email that is not one of the three kinds `canSendAgain` allows.
export const retry = adminMutation({
  args: { outboxId: v.id("outbox") },
  handler: async (ctx, { outboxId }): Promise<null> => {
    const row = await ctx.db.get(outboxId);
    if (row === null) {
      fail("NOT_FOUND", "That email doesn't exist any more.");
    }
    const result = await resultOf(ctx, row);
    if (result?.outcome === "sent") {
      fail("CONFLICT", "That email was already sent.");
    }
    if (!canSendAgain(row, result)) {
      fail(
        "CONFLICT",
        "Only an email that failed, or that the daily limit turned away, can be sent again.",
      );
    }
    if (result?.outcome === "failed") await ctx.db.delete(result._id);
    await ctx.db.patch(row._id, {
      status: "pending",
      attempts: 0,
      lastError: undefined,
      skipReason: undefined,
      // It is waiting again, so it has not been delivered, and n8n has not reported on the new send.
      deliveredAt: undefined,
      reportedAt: undefined,
      nextAttemptAt: Date.now(),
      retries: (row.retries ?? 0) + 1,
    });
    await queueDelivery(ctx, row._id);
    await writeAudit(ctx, {
      actorId: ctx.user._id,
      action: "automation.retried",
      ...auditTarget(row),
    });
    return null;
  },
});

// ---- running the reminders now ----------------------------------------------------------

// Asks n8n to send the overdue reminders now, without waiting for its own schedule. The request is
// sent by a run of its own (`triggerReminders`), and an admin can ask six times an hour.
export const runReminders = adminMutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    await enforceLimit(ctx, "runReminders", ctx.user._id);
    await writeAudit(ctx, {
      actorId: ctx.user._id,
      action: "automation.reminders_run",
      targetType: "automation",
      targetId: "reminders",
    });
    await ctx.scheduler.runAfter(0, internal.automation.triggerReminders, {
      requestedAt: Date.now(),
    });
    return null;
  },
});
