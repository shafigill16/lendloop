import { createHash, timingSafeEqual } from "node:crypto";

// The private link that signs a reviewer in as the demo admin. This file holds the decisions, so
// they can be tested without a server; app/api/reviewer/route.ts does the rest.
//
//   REVIEWER_LINK_CODE     a random code of 32 characters or more, made of letters, digits, hyphens
//                          and underscores only (hex or base64url): the only secret in the link
//   REVIEWER_LINK_EXPIRES  an ISO 8601 date and time with a zone, "2026-12-31T23:59:59Z": when it
//                          ends, at most 90 days from now (a link set further out is off)
//   REVIEWER_USER_ID       the Clerk id of the demo account the link signs in as
//
// The route reads them when each request comes in, not once when the server starts, so within one
// deployment a change shows at once. On Vercel, though, a variable that is changed or removed
// reaches only a NEW deployment: to switch the link off, or to change its code, change the
// variable and then redeploy production (redeploying the same commit is enough). The end date is
// the one switch that needs nothing done: when it passes, the link is off.

export type ReviewerCheck = "ok" | "off" | "expired" | "wrong";

export type ReviewerEnv = {
  code?: string;
  expires?: string;
  userId?: string;
};

// A code shorter than this is not accepted as the link's code, so a weak one set by mistake does
// not leave the link open to guessing.
export const MIN_CODE_LENGTH = 32;

// The code goes into a web address, so it has to come back out of one unchanged. A "+" is read as a
// space, and "/", "=", "%", "." and the rest are not safe either, so a code may hold only letters,
// digits, hyphens and underscores: hex, or base64url. One that does not is off. (Sent as a "+" it
// would not match, and sent as "%2B" it would only work if everyone who used the link did so.)
const CODE_FORMAT = /^[A-Za-z0-9_-]+$/;

// Spaces and line breaks around a value pasted into a dashboard go unseen, so they are not part of it.
const clean = (value: string | undefined): string => (value ?? "").trim();

// The furthest ahead a link may be set to end. A link is meant to be short-lived, so one that ends
// later than this is taken for a mistake (a year typed wrong, a far-off placeholder left in) and
// counts as off.
export const MAX_HORIZON_DAYS = 90;
const MAX_HORIZON_MS = MAX_HORIZON_DAYS * 24 * 60 * 60 * 1000;

// An ISO 8601 date and time with a zone: "2026-12-31T23:59:59Z" or "2026-12-31T23:59:59+05:00".
// A date on its own, or a time with no zone, is not read: each would mean another moment on another
// machine, and a link that ends at the wrong moment is worse than one that is plainly off.
// The groups are year, month, day, hour, minute, second, and the zone's hours and minutes.
const END_FORMAT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isLeapYear = (year: number) =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

// Whether `text` is an ISO 8601 date and time with a zone that names a moment that exists. This is
// decided here and not left to Date.parse, which reads 2026-02-30 as 2 March and 24:00 as the next
// day's 00:00, so a typo would end the link on a day nobody typed. A day has to be in its month
// (29 February only in a leap year), the time has to be 00:00:00 to 23:59:59, and a zone has to be
// at most 23:59 from UTC.
export function isRealMoment(text: string): boolean {
  const typed = END_FORMAT.exec(text);
  if (typed === null) return false;
  const [year, month, day, hour, minute, second, zoneHour, zoneMinute] = typed
    .slice(1)
    .map((part) => (part === undefined ? 0 : Number(part)));
  if (month < 1 || month > 12) return false;
  const daysInMonth = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1];
  return (
    day >= 1 &&
    day <= daysInMonth &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    zoneHour <= 23 &&
    zoneMinute <= 59
  );
}

// The end date in milliseconds, or null when it is missing, cannot be read or is not a real moment.
function endOf(expires: string | undefined): number | null {
  const text = clean(expires);
  if (!isRealMoment(text)) return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : at;
}

const digest = (text: string): Buffer =>
  createHash("sha256").update(text, "utf8").digest();

// Compares two codes without the time taken telling anything about them. Each is hashed first, so
// the two buffers are 32 bytes whatever was sent (timingSafeEqual refuses buffers of different
// lengths, and a code's length is itself something not to give away), and the comparison takes the
// same time wherever the codes first differ.
function sameCode(sent: string, configured: string): boolean {
  return timingSafeEqual(digest(sent), digest(configured));
}

// What to do with one request for the link: let it through ("ok"), or refuse it because the link
// is not set up ("off"), has ended ("expired") or was given the wrong code ("wrong"). The route
// answers all three refusals the same way; the difference is kept for tests and for reading code.
//
// The codes are compared on every request, switched off or not, so no answer is quicker to give
// than another.
export function checkReviewerRequest(input: {
  code: string | null;
  env: ReviewerEnv;
  now: Date;
}): ReviewerCheck {
  const configured = clean(input.env.code);
  const matches = sameCode(input.code ?? "", configured);

  const endsAt = endOf(input.env.expires);
  if (
    configured.length < MIN_CODE_LENGTH ||
    !CODE_FORMAT.test(configured) ||
    clean(input.env.userId) === "" ||
    endsAt === null ||
    // Further out than the horizon. A time that is not a date (NaN) is not, and is dealt with below.
    endsAt - input.now.getTime() > MAX_HORIZON_MS
  ) {
    return "off";
  }
  // The link ends at the moment it is given, so that moment itself is too late. Written so that a
  // time that is not a date (NaN) is too late as well, never in time.
  if (!(input.now.getTime() < endsAt)) return "expired";
  return matches ? "ok" : "wrong";
}

// The three variables, as the process holds them right now, without the spaces and line breaks
// around them (one that is only spaces is not set). The route uses what this hands back as it is.
export function readReviewerEnv(
  source: Record<string, string | undefined> = process.env,
): ReviewerEnv {
  const read = (name: string): string | undefined => clean(source[name]) || undefined;
  return {
    code: read("REVIEWER_LINK_CODE"),
    expires: read("REVIEWER_LINK_EXPIRES"),
    userId: read("REVIEWER_USER_ID"),
  };
}
