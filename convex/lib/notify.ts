import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { LoanEventType } from "./constants";
import { recipientRole } from "./events";
import { isSecretConfigured } from "./signing";

// What an email is made of, and the limits on sending them. Nothing here sends anything: it builds
// the payload for one queued notification and keeps the counts the limits are checked against.

// The most emails sent in one UTC day. One past it is skipped, not held over to the next day: an
// admin can send it again from the Automation tab.
export const EMAIL_DAILY_CAP = 80;

// How many times a notification is tried before it is marked failed.
export const MAX_ATTEMPTS = 5;

// How long to wait after each failed attempt but the last, which is the one that gives up: 1
// minute, 5 minutes, 30 minutes, 2 hours.
export const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000] as const;

// How long one request to n8n may take before it counts as a failure.
export const REQUEST_TIMEOUT_MS = 10_000;

// Seed users stand in for people in the demo data. They have no address, or one at example.com,
// which is reserved for examples, so an email to one could never arrive and must never be tried.
// The check is on the text as written, whatever its case or spacing.
export function isSeedAddress(email: string | undefined): boolean {
  const address = email?.trim().toLowerCase() ?? "";
  return address === "" || address.endsWith("@example.com");
}

// Which email is sent for each event. The names are the n8n workflow's own.
export type NotificationTemplate =
  | "loan_requested"
  | "loan_approved"
  | "loan_declined"
  | "request_cancelled"
  | "booking_cancelled"
  | "booking_called_off"
  | "loan_returned"
  | "request_closed_listing_removed"
  | "listing_taken_down";

const TEMPLATE: Record<
  Exclude<LoanEventType, "cancelled">,
  NotificationTemplate
> = {
  requested: "loan_requested",
  approved: "loan_approved",
  declined: "loan_declined",
  called_off: "booking_called_off",
  returned: "loan_returned",
  listing_removed: "request_closed_listing_removed",
  listing_taken_down: "listing_taken_down",
};

// The email for an event. A cancellation is the one event that reads two ways: the borrower can
// withdraw a request nobody had answered, or a booking the owner had already approved, and the
// owner is told differently. An approval is what sets `decidedAt`, so that tells them apart. A loan
// that cannot be found was never decided, as far as anyone can tell.
export function templateFor(
  type: LoanEventType,
  loan: Doc<"loans"> | null,
): NotificationTemplate {
  if (type === "cancelled") {
    return loan?.decidedAt === undefined
      ? "request_cancelled"
      : "booking_cancelled";
  }
  return TEMPLATE[type];
}

// What is sent to n8n for one notification: what the email needs, and nothing else. The other
// person on a loan is a first name only, and no id of anyone is in it.
export type NotificationPayload = {
  eventId: string;
  // What the email service keeps to recognise a send it has already done. It is the event id until
  // an admin sends the row again, and then a new one for each time, because the service would
  // otherwise answer a repeat from its memory of the first one instead of trying again.
  idempotencyKey: string;
  template: NotificationTemplate;
  toolName: string;
  startDate?: string;
  endDate?: string;
  // Why an admin took a listing down. Only the owner's takedown notice has one.
  reason?: string;
  recipient: { firstName: string; email: string };
  otherFirstName?: string;
  link: string;
};

// The payload for one outbox row, or the reason it is not to be emailed at all. Seed users and
// people with no address are skipped before anything else is read.
export async function buildNotification(
  ctx: QueryCtx,
  row: Doc<"outbox">,
  appUrl: string,
): Promise<
  { payload: NotificationPayload } | { skip: "seed_user" | "no_email" }
> {
  const recipient = await ctx.db.get(row.recipientId);
  // A recipient whose row is gone has no address either.
  if (recipient === null || !recipient.email) return { skip: "no_email" };
  if (isSeedAddress(recipient.email)) return { skip: "seed_user" };

  // A takedown is about a listing, so no loan is part of it, whatever its row says.
  const loanId = row.type === "listing_taken_down" ? undefined : row.loanId;
  const loan = loanId === undefined ? null : await ctx.db.get(loanId);
  // Rows queued before they carried a tool are read through their loan.
  const toolId = row.toolId ?? loan?.toolId;
  const tool = toolId === undefined ? null : await ctx.db.get(toolId);

  // One slash between the address and the path, whether or not the address ends in one.
  const base = appUrl.replace(/\/+$/, "");
  const retries = row.retries ?? 0;
  const payload: NotificationPayload = {
    eventId: row.eventId,
    idempotencyKey:
      retries > 0 ? `${row.eventId}:retry-${retries}` : row.eventId,
    template: templateFor(row.type, loan),
    // The same words the app's own pages use for a listing that cannot be found.
    toolName: tool?.name ?? "Removed listing",
    recipient: { firstName: recipient.firstName, email: recipient.email },
    // The loan, when there is one. Otherwise the person's own listings, which is where a takedown
    // is explained.
    link:
      loanId === undefined ? `${base}/me/listings` : `${base}/loans/${loanId}`,
  };

  if (loan !== null) {
    payload.startDate = loan.startDate;
    payload.endDate = loan.endDate;
    const other = await ctx.db.get(
      recipientRole(row.type) === "owner" ? loan.borrowerId : loan.ownerId,
    );
    payload.otherFirstName = other?.firstName ?? "Neighbour";
  }
  if (row.type === "listing_taken_down" && tool?.removedReason !== undefined) {
    payload.reason = tool.removedReason;
  }
  return { payload };
}

// What the report of how a notification went is filed under. A notification is told apart by its
// event, so each email has one record however often n8n reports it.
export const notificationKey = (eventId: string) => `notification:${eventId}`;

// How many emails have been sent on a UTC day, written YYYY-MM-DD.
export async function emailsSentOn(
  ctx: QueryCtx,
  day: string,
): Promise<number> {
  const row = await ctx.db
    .query("emailDays")
    .withIndex("by_day", (q) => q.eq("day", day))
    .unique();
  return row?.count ?? 0;
}

// Adds one to the day's count. The day has a single row, made by its first email.
export async function countEmail(ctx: MutationCtx, day: string): Promise<void> {
  const row = await ctx.db
    .query("emailDays")
    .withIndex("by_day", (q) => q.eq("day", day))
    .unique();
  if (row === null) {
    await ctx.db.insert("emailDays", { day, count: 1 });
  } else {
    await ctx.db.patch(row._id, { count: row.count + 1 });
  }
}

// Whether an admin has held every notification. With no settings row, nothing is held.
export async function notificationsPaused(ctx: QueryCtx): Promise<boolean> {
  const settings = await ctx.db.query("automationSettings").first();
  return settings?.notificationsPaused ?? false;
}

// An address from the deployment's settings (the address of n8n's webhooks, or of this app) as it is
// used: with the spaces or newline that pasting it can bring taken off, and no slash at the end, so
// that one slash goes between it and a path. Nothing at all when the setting is not set, or is not an
// address that starts with http:// or https://. Every place that reads either one reads it through
// this, so they all take the same value.
export function settingUrl(value: string | undefined): string | undefined {
  const url = value?.trim().replace(/\/+$/, "");
  return url !== undefined && /^https?:\/\//.test(url) ? url : undefined;
}

// Whether the link to n8n is set up: the address of its webhooks and the address of this app are
// there (`settingUrl`), and so are both signing secrets, each exactly 64 lowercase hex digits. The
// signing code will sign with any text it is given, so every place that sends asks this first. With
// any one of the four missing, nothing is queued for sending and nothing is sent, and what is
// waiting stays waiting. It is read from the deployment's settings each time, so setting or clearing
// one takes effect at once.
export function automationConfigured(): boolean {
  return (
    settingUrl(process.env.N8N_WEBHOOK_BASE_URL) !== undefined &&
    settingUrl(process.env.APP_URL) !== undefined &&
    isSecretConfigured(process.env.LENDLOOP_TO_N8N_SECRET) &&
    isSecretConfigured(process.env.N8N_TO_LENDLOOP_SECRET)
  );
}
