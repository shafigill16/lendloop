import { todayUtc } from "@/convex/lib/dates";
import { formatDateOnly } from "./date-only";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// How often a page needs to make its labels again to keep them true. The smallest step of
// formatAgo is a minute, so twice a minute keeps a label within half a minute of the truth.
export const AGO_REFRESH_MS = 30_000;

// How long ago a moment was, in the words a person would use. `at` and `now` are milliseconds
// since 1970, as the server stores them, and the text comes from those two alone: a page that
// keeps its own `now` writes every label against the same moment.
//
//   under 60 seconds       just now
//   1 to 59 minutes        1 minute ago, 2 minutes ago, ...
//   1 to 23 hours          1 hour ago, 2 hours ago, ...
//   24 to 47 hours         yesterday
//   2 to 30 days           2 days ago, 3 days ago, ...
//   31 days and more       12 Dec 2026
//
// The units are whole ones, rounded down. "Yesterday" is how long ago it was, not the calendar
// day. The date is the day in UTC, which reads the same for everyone. A moment that is not in the
// past yet is "just now": the server's clock and the viewer's can differ a little.
export function formatAgo(at: number, now: number): string {
  const elapsed = now - at;
  if (elapsed < MINUTE) return "just now";
  if (elapsed < 2 * MINUTE) return "1 minute ago";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} minutes ago`;
  if (elapsed < 2 * HOUR) return "1 hour ago";
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} hours ago`;
  if (elapsed < 2 * DAY) return "yesterday";
  const days = Math.floor(elapsed / DAY);
  if (days <= 30) return `${days} days ago`;
  return formatDateOnly(todayUtc(at));
}
