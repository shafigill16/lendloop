import type { Doc, Id } from "../_generated/dataModel";
import type { LoanEventType } from "./constants";
import { MAX_ATTEMPTS, notificationKey } from "./notify";

// What a loan's page says about the emails sent for it: one line for each email, and one for each
// overdue reminder, in plain words. The lines are made from the rows of the outbox and from what n8n
// reported about each email, and they hold a first name and nothing else about a person. What n8n
// said when an email could not be sent is not in them.

export type TimelineEntry = {
  // Different for every entry in a list, for a screen to hang on to.
  key: string;
  // When an email went out, in milliseconds: when n8n reported how it went (sent or failed), and
  // while there is no result yet, when it was queued. For a reminder, when its result came in.
  at: number;
  // All went well, it is on its way, it did not reach the person, or it was left unsent on purpose.
  tone: "done" | "waiting" | "problem" | "muted";
  text: string;
};

// What each email is called, in a line of the timeline and in the admin's list of problems.
export const EMAIL_LABELS: Record<LoanEventType, string> = {
  requested: "Request email",
  approved: "Approval email",
  declined: "Decline email",
  cancelled: "Cancellation email",
  called_off: "Call-off email",
  returned: "Return receipt",
  listing_removed: "Listing-removed email",
  listing_taken_down: "Takedown email",
};

// What someone is called when their row is gone, the same as on every other screen.
const UNKNOWN_NAME = "Neighbour";

// Why a row was left unsent on purpose. A row is only ever skipped for one of the three, so the
// last line is for one that has no reason written down.
function skippedText(
  reason: Doc<"outbox">["skipReason"],
  name: string,
): string {
  switch (reason) {
    case "seed_user":
      return `Not emailed: ${name} is a demo account`;
    case "no_email":
      return "Not emailed: no address on file";
    case "daily_limit":
      return "Not emailed: today's email limit was reached";
    default:
      return "Not emailed";
  }
}

// The line for one row, as it stands now. What n8n reported decides it only once the row has been
// delivered: a row that is waiting is still being tried, so a result on file for it is from an
// earlier try and says nothing about the new one.
function rowEntry(
  row: Doc<"outbox">,
  result: Doc<"automationEvents"> | undefined,
  name: string,
): TimelineEntry {
  const email = EMAIL_LABELS[row.type];
  const entry = (
    tone: TimelineEntry["tone"],
    text: string,
    at: number = row._creationTime,
  ): TimelineEntry => ({
    key: `outbox:${row._id}`,
    at,
    tone,
    text,
  });

  switch (row.status) {
    case "pending":
      // `attempts` is the number of tries made so far, and a try that is made and counted has failed
      // (a success ends the row as delivered), so the first failure reads as 1 of 5.
      return row.attempts === 0
        ? entry("waiting", `${email} to ${name} queued`)
        : entry(
            "waiting",
            `Couldn't reach the automation, trying again (${row.attempts} of ${MAX_ATTEMPTS})`,
          );
    case "delivered":
      if (result === undefined) {
        return entry("waiting", `${email} to ${name} handed to the automation`);
      }
      // Dated by when n8n reported the result, not by when the email was queued.
      return result.outcome === "sent"
        ? entry("done", `${email} sent to ${name}`, result._creationTime)
        : entry(
            "problem",
            `${email} to ${name} couldn't be sent`,
            result._creationTime,
          );
    case "failed":
      return entry(
        "problem",
        `${email} to ${name} failed after ${MAX_ATTEMPTS} tries`,
      );
    case "paused":
      return entry(
        "muted",
        `${email} to ${name} on hold while notifications are paused`,
      );
    case "skipped":
      return entry("muted", skippedText(row.skipReason, name));
  }
}

function reminderEntry(
  record: Doc<"automationEvents">,
  name: string,
): TimelineEntry {
  const sent = record.outcome === "sent";
  return {
    key: `reminder:${record._id}`,
    at: record._creationTime,
    tone: sent ? "done" : "problem",
    text: sent
      ? `Overdue reminder sent to ${name}`
      : `Overdue reminder to ${name} couldn't be sent`,
  };
}

// The lines for a loan, newest first: one for each of its outbox rows, and one for each of its
// reminder records. `events` is every record kept for the loan; the ones that are the result of an
// email are not lines of their own but are read for the row they are about, found by its key.
// `names` holds the first name of each person an email was for.
export function timelineEntries(
  rows: Doc<"outbox">[],
  events: Doc<"automationEvents">[],
  names: Record<Id<"users">, string>,
): TimelineEntry[] {
  const nameOf = (id: Id<"users"> | undefined) =>
    (id === undefined ? undefined : names[id]) ?? UNKNOWN_NAME;
  const results = new Map(
    events
      .filter((record) => record.kind === "notification")
      .map((record) => [record.key, record] as const),
  );
  return [
    ...rows.map((row) =>
      rowEntry(
        row,
        results.get(notificationKey(row.eventId)),
        nameOf(row.recipientId),
      ),
    ),
    ...events
      .filter((record) => record.kind === "reminder")
      .map((record) => reminderEntry(record, nameOf(record.recipientId))),
  ].sort((a, b) => b.at - a.at);
}
