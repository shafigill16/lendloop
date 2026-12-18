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

// The three variables, as the process holds them right now.
export function readReviewerEnv(
  source: Record<string, string | undefined> = process.env,
): ReviewerEnv {
  return {
    code: source.REVIEWER_LINK_CODE,
    expires: source.REVIEWER_LINK_EXPIRES,
    userId: source.REVIEWER_USER_ID,
  };
}

export type RateLimiter = {
  // Whether `key` may make one more request at `now` (milliseconds), and counts it when it may.
  // A refused request is not counted.
  allow(key: string, now: number): boolean;
  // How many keys are being remembered.
  size(): number;
};

// A limit of `limit` requests in any `windowMs` for each key, kept in this process's memory. That
// makes it best effort, and it is meant to be read that way: a serverless host runs several
// copies of the route, each with a count of its own, and a copy that starts again starts at
// nothing. It slows someone guessing at the code from one address; the length and randomness of
// the code are what stop the guessing. At most `maxKeys` keys are remembered, so a flood of
// made-up addresses cannot fill the memory: the ones quiet for a whole window go first, then the
// ones quiet for longest, and a key that is forgotten starts again from nothing.
export function createRateLimiter(options: {
  limit: number;
  windowMs: number;
  maxKeys: number;
}): RateLimiter {
  const { limit, windowMs, maxKeys } = options;
  // Each key's allowed requests, as times, oldest first. A key is put back at the end of the map
  // each time it is used, so the first key in the map is the one quiet for longest.
  const uses = new Map<string, number[]>();

  function forget(now: number): void {
    for (const [key, times] of uses) {
      if (now - times[times.length - 1] >= windowMs) uses.delete(key);
    }
    while (uses.size > maxKeys) {
      const quietest = uses.keys().next();
      if (quietest.done) break;
      uses.delete(quietest.value);
    }
  }

  return {
    allow(key, now) {
      const recent = (uses.get(key) ?? []).filter((time) => now - time < windowMs);
      const allowed = recent.length < limit;
      if (allowed) recent.push(now);
      uses.delete(key);
      if (recent.length > 0) uses.set(key, recent);
      if (uses.size > maxKeys) forget(now);
      return allowed;
    },
    size: () => uses.size,
  };
}

// The longest an address is kept, so what is remembered for each stays small.
const MAX_ADDRESS_LENGTH = 64;

// Who is asking, as the host reports it: the first address in x-forwarded-for, else x-real-ip. Vercel
// overwrites x-forwarded-for with the address of the connection (its request-header docs say it does
// this to stop spoofing), so a visitor cannot choose it; anywhere else, check that the host does
// the same before relying on it. Requests that say nothing share the one name "unknown".
export function clientAddress(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const real = headers.get("x-real-ip")?.trim();
  return (forwarded || real || "unknown").slice(0, MAX_ADDRESS_LENGTH);
}
