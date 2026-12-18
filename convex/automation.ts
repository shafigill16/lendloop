import type { WithoutSystemFields } from "convex/server";
import { v, type Infer, type ObjectType } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { REMINDER_MAX_DAYS } from "./lib/constants";
import { daysBetween, todayUtc } from "./lib/dates";
import {
  EMAIL_DAILY_CAP,
  automationConfigured,
  countEmail,
  emailsSentOn,
  isSeedAddress,
  notificationKey,
  notificationsPaused,
  settingUrl,
} from "./lib/notify";
import { cleanText } from "./lib/text";
import { postToN8n, webhookUrl } from "./outbox";

// What n8n asks of the app and tells it, behind the signed endpoints in http.ts: which loans are
// overdue and need a reminder, how each email went, and which runs of a workflow failed. Each of
// those functions is internal, and runs only once http.ts has checked the signature. The one
// request that goes the other way is at the end: an admin's "run the reminders now"
// (automationAdmin.ts), which is sent to n8n from here.

// Text from n8n as it is kept (`cleanText`: addresses hidden, trimmed, cut to 500 characters). Nothing
// at all when there is nothing left of it. The endpoints clean what they pass on, and this does it
// again for the other callers these functions have, such as the operator.
function clean(text: string | undefined): string | undefined {
  const kept = text === undefined ? "" : cleanText(text);
  return kept === "" ? undefined : kept;
}

// What an email result is filed under. A notification is told apart by its event (`notificationKey`,
// which the timeline reads it by too), and a reminder by its loan and the day it is for, so each
// email has one record however often it is reported.
const reminderKey = (loanId: string, day: string) => `overdue:${loanId}:${day}`;

// ---- the loans that are overdue ---------------------------------------------------------

// What n8n needs to write one reminder. The borrower is the one written to, so the address in it
// is theirs alone. The owner is a first name and nothing more, and no id of a person is in it. The
// date is the day the reminder is for, which n8n sends back with how it went.
export type Reminder = {
  loanId: Id<"loans">;
  date: string;
  toolName: string;
  endDate: string;
  daysOverdue: number;
  recipient: { firstName: string; email: string };
  ownerFirstName: string;
  link: string;
};

export type DueReminders = {
  date: string;
  paused: boolean;
  reminders: Reminder[];
  // How many reminders are due but were left out because today's emails are used up.
  heldBackForLimit: number;
};

// The order the day's limit trims in: the loan that has been overdue longest first, and of two that
// ended on the same day, the one made first. The same loans lead from one request to the next.
function mostOverdueFirst(a: Doc<"loans">, b: Doc<"loans">): number {
  if (a.endDate !== b.endDate) return a.endDate < b.endDate ? -1 : 1;
  return a._creationTime - b._creationTime;
}

// The reminders to send on `today`, a UTC day written YYYY-MM-DD: one for each loan that is
// approved, not back and 1 to REMINDER_MAX_DAYS (14) days past its last day, whose borrower can be emailed and has not been sent
// today's reminder. A reminder that failed is still due, so n8n can try it again. At most what is
// left of today's emails are returned, and the rest are counted, not listed. While notifications
// are paused nothing is due. Null when the address of the app is not set (or is not an http or https
// address), since a reminder would have no link to point at.
export const dueReminders = internalQuery({
  args: { today: v.string() },
  handler: async (ctx, { today }): Promise<DueReminders | null> => {
    // The same address, in the same form, as the links of the notifications: one slash between it and
    // the path.
    const base = settingUrl(process.env.APP_URL);
    if (base === undefined) return null;

    if (await notificationsPaused(ctx)) {
      return { date: today, paused: true, reminders: [], heldBackForLimit: 0 };
    }

    const approved = await ctx.db
      .query("loans")
      .withIndex("by_status", (q) => q.eq("status", "approved"))
      .collect();
    const overdue = approved
      .filter((loan) => {
        if (loan.returnedAt !== undefined) return false;
        // Past its last day, and not for longer than the reminders go on. This comes before the
        // day's email limit is counted, so a loan past the cap neither takes room nor is held back.
        const days = daysBetween(loan.endDate, today);
        return days >= 1 && days <= REMINDER_MAX_DAYS;
      })
      .sort(mostOverdueFirst);

    const due: Array<{
      loan: Doc<"loans">;
      firstName: string;
      email: string;
    }> = [];
    for (const loan of overdue) {
      const borrower = await ctx.db.get(loan.borrowerId);
      const email = borrower?.email;
      // Seed users and people with no address are never written to, and a borrower whose row is
      // gone has none either.
      if (borrower === null || !email || isSeedAddress(email)) continue;
      const record = await ctx.db
        .query("automationEvents")
        .withIndex("by_key", (q) => q.eq("key", reminderKey(loan._id, today)))
        .unique();
      if (record?.outcome === "sent") continue;
      due.push({ loan, firstName: borrower.firstName, email });
    }

    const room = Math.max(
      0,
      EMAIL_DAILY_CAP - (await emailsSentOn(ctx, today)),
    );
    const reminders = await Promise.all(
      due
        .slice(0, room)
        .map(async ({ loan, firstName, email }): Promise<Reminder> => {
          const [tool, owner] = await Promise.all([
            ctx.db.get(loan.toolId),
            ctx.db.get(loan.ownerId),
          ]);
          return {
            loanId: loan._id,
            date: today,
            // The same words the app's own pages use for a listing or a person that cannot be found.
            toolName: tool?.name ?? "Removed listing",
            endDate: loan.endDate,
            // The day after the last day is the first day overdue.
            daysOverdue: daysBetween(loan.endDate, today),
            recipient: { firstName, email },
            ownerFirstName: owner?.firstName ?? "Neighbour",
            link: `${base}/loans/${loan._id}`,
          };
        }),
    );
    return {
      date: today,
      paused: false,
      reminders,
      heldBackForLimit: due.length - reminders.length,
    };
  },
});

// ---- how each email went ----------------------------------------------------------------

const vOutcome = v.union(v.literal("sent"), v.literal("failed"));
export type Outcome = Infer<typeof vOutcome>;

// What n8n reports about one email: a notification from the outbox, found by its event, or the
// reminder for a loan on a day. A notification names its event and a reminder its loan and its
// day. The error is the reason it failed, when it did.
const resultArgs = {
  kind: v.union(v.literal("notification"), v.literal("reminder")),
  eventId: v.optional(v.string()),
  loanId: v.optional(v.string()),
  date: v.optional(v.string()),
  outcome: vOutcome,
  error: v.optional(v.string()),
};

// What a record is about, as far as it is known from the thing it reports on.
type Subject = Omit<
  WithoutSystemFields<Doc<"automationEvents">>,
  "outcome" | "error"
>;

// The record's key and the people and loan behind it, or null when what the result is about is not
// there: a notification nobody queued, a loan that does not exist, or a result that does not say
// which one it is about.
async function subjectOf(
  ctx: QueryCtx,
  about: ObjectType<typeof resultArgs>,
): Promise<Subject | null> {
  if (about.kind === "notification") {
    const { eventId } = about;
    if (eventId === undefined) return null;
    const row = await ctx.db
      .query("outbox")
      .withIndex("by_event", (q) => q.eq("eventId", eventId))
      .unique();
    if (row === null) return null;
    return {
      key: notificationKey(row.eventId),
      kind: "notification",
      outboxId: row._id,
      // A takedown notice is about a listing, so its row has no loan.
      loanId: row.loanId,
      recipientId: row.recipientId,
    };
  }
  const { loanId: text, date } = about;
  if (text === undefined || date === undefined) return null;
  // A text that is not the id of a loan reads as no loan, the same as one that has been deleted.
  const loanId = ctx.db.normalizeId("loans", text);
  const loan = loanId === null ? null : await ctx.db.get(loanId);
  if (loan === null) return null;
  return {
    key: reminderKey(loan._id, date),
    kind: "reminder",
    loanId: loan._id,
    recipientId: loan.borrowerId,
  };
}

// Writes down how an email went, unless that is already known. There is one record to a key. The
// same answer again changes nothing. A failure is replaced by a send, since a retry can get
// through, but a send is never undone by a failure that arrives late. Says whether the record
// changed.
async function saveOutcome(
  ctx: MutationCtx,
  subject: Subject,
  outcome: Outcome,
  error: string | undefined,
): Promise<boolean> {
  const existing = await ctx.db
    .query("automationEvents")
    .withIndex("by_key", (q) => q.eq("key", subject.key))
    .unique();
  if (existing === null) {
    await ctx.db.insert("automationEvents", { ...subject, outcome, error });
    return true;
  }
  if (existing.outcome === "failed" && outcome === "sent") {
    // The error of the failure goes: a send has none.
    await ctx.db.patch(existing._id, { outcome, error: undefined });
    return true;
  }
  return false;
}

// Notes when n8n first reported on an email that was handed to it, sent or failed alike. The health
// reads that to tell an email n8n has dealt with from one it took and lost. A later report leaves the
// time as it was, and a reminder, which has no row in the outbox, has nothing to mark.
async function markReported(
  ctx: MutationCtx,
  outboxId: Id<"outbox"> | undefined,
): Promise<void> {
  if (outboxId === undefined) return;
  const row = await ctx.db.get(outboxId);
  if (row !== null && row.reportedAt === undefined) {
    await ctx.db.patch(row._id, { reportedAt: Date.now() });
  }
}

// Records how a notification or a reminder went. "recorded" when the record was made or changed,
// "duplicate" when it was already known, and "not_found" for an event or a loan that is not there.
// A notification was counted against the day's emails when it was claimed, so only a reminder is
// counted here, once, on the day its result comes in, and only when it has just become sent. Any
// report on a notification marks the email's row as reported, even one that is a duplicate.
export const recordResult = internalMutation({
  args: resultArgs,
  handler: async (
    ctx,
    result,
  ): Promise<"recorded" | "duplicate" | "not_found"> => {
    const subject = await subjectOf(ctx, result);
    if (subject === null) return "not_found";
    await markReported(ctx, subject.outboxId);

    // A send carries no error, whatever was posted with it.
    const error = result.outcome === "failed" ? clean(result.error) : undefined;
    if (!(await saveOutcome(ctx, subject, result.outcome, error))) {
      return "duplicate";
    }
    if (result.kind === "reminder" && result.outcome === "sent") {
      await countEmail(ctx, todayUtc(Date.now()));
    }
    return "recorded";
  },
});

// ---- runs of a workflow that failed -----------------------------------------------------

// Records a failed run of an n8n workflow, as its error workflow reports it. A run is recorded
// once: it is reported again when n8n retries the report, and that adds nothing. True when the run
// was recorded now.
export const recordFailure = internalMutation({
  args: {
    executionId: v.string(),
    workflow: v.string(),
    node: v.optional(v.string()),
    message: v.string(),
  },
  handler: async (
    ctx,
    { executionId, workflow, node, message },
  ): Promise<boolean> => {
    const known = await ctx.db
      .query("automationFailures")
      .withIndex("by_execution", (q) => q.eq("executionId", executionId))
      .first();
    if (known !== null) return false;
    await ctx.db.insert("automationFailures", {
      executionId,
      workflow: clean(workflow) ?? "",
      node: clean(node),
      message: clean(message) ?? "",
    });
    return true;
  },
});

// ---- asking n8n to run the reminders now ------------------------------------------------

// The path of n8n's webhook that sends the overdue reminders, under the address in
// N8N_WEBHOOK_BASE_URL.
const RUN_REMINDERS_PATH = "lendloop-run-reminders";

// What a request that did not get through is filed under in the list of failed runs of the n8n
// workflows, which is where an admin looks for it.
const RUN_REMINDERS_WORKFLOW = "Run reminders now";

// Sends the request that `runReminders` queued: a signed POST of the time it was made, to n8n's
// webhook for it, the same way a notification is sent. n8n's reminders workflow reads the loans that
// are overdue from `GET /automation/overdue`. A request that does not get through is not tried
// again, since the admin can press the button once more. It is recorded as a failed run of a
// workflow called "Run reminders now", with one of the short reasons the outbox keeps (`HTTP 500`,
// `timeout`, `network error`, `not configured`), so the admin sees it among the failed runs.
export const triggerReminders = internalAction({
  args: { requestedAt: v.number() },
  // The return type is written out because this action calls functions of its own module through
  // `internal`. Left to be worked out, TypeScript finds the type of each depends on the other.
  handler: async (ctx, { requestedAt }): Promise<void> => {
    const baseUrl = settingUrl(process.env.N8N_WEBHOOK_BASE_URL);
    const result =
      automationConfigured() && baseUrl !== undefined
        ? await postToN8n(
            webhookUrl(baseUrl, RUN_REMINDERS_PATH),
            { requestedAt },
            process.env.LENDLOOP_TO_N8N_SECRET,
          )
        : { ok: false as const, error: "not configured" };
    if (result.ok) return;
    await ctx.runMutation(internal.automation.recordFailure, {
      executionId: `trigger:${crypto.randomUUID()}`,
      workflow: RUN_REMINDERS_WORKFLOW,
      message: result.error,
    });
  },
});
