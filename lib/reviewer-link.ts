import { createHash, timingSafeEqual } from "node:crypto";

// The private link that signs a reviewer in as the demo admin. This file holds the decisions, so
// they can be tested without a server; app/api/reviewer/route.ts does the rest.
//
//   REVIEWER_LINK_CODE     a random code of 32 characters or more: the only secret in the link
//   REVIEWER_LINK_EXPIRES  an ISO 8601 date and time with a zone, "2026-12-31T23:59:59Z": when it ends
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

// Spaces and line breaks around a value pasted into a dashboard go unseen, so they are not part of it.
const clean = (value: string | undefined): string => (value ?? "").trim();

// An ISO 8601 date and time with a zone: "2026-12-31T23:59:59Z" or "2026-12-31T23:59:59+05:00".
// A date on its own, or a time with no zone, is not read: each would mean another moment on another
// machine, and a link that ends at the wrong moment is worse than one that is plainly off.
const END_FORMAT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

// The end date in milliseconds, or null when it is missing or cannot be read.
function endOf(expires: string | undefined): number | null {
  const text = clean(expires);
  if (!END_FORMAT.test(text)) return null;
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
    clean(input.env.userId) === "" ||
    endsAt === null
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
