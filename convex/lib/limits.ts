import { HOUR, RateLimiter } from "@convex-dev/rate-limiter";
import { components } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { fail } from "./errors";

// Fixed windows of one hour, counted per user. The count is part of the calling mutation's
// transaction, so a request that goes on to fail does not use up any of the allowance.
export const rateLimiter = new RateLimiter(components.rateLimiter, {
  createTool: { kind: "fixed window", rate: 10, period: HOUR },
  requestLoan: { kind: "fixed window", rate: 20, period: HOUR },
  // An admin asking n8n to send the overdue reminders now.
  runReminders: { kind: "fixed window", rate: 6, period: HOUR },
});

// Counts one use of the limit for this user, and refuses when they are out of them.
export async function enforceLimit(
  ctx: MutationCtx,
  name: "createTool" | "requestLoan" | "runReminders",
  userId: Id<"users">,
): Promise<void> {
  const { ok, retryAfter } = await rateLimiter.limit(ctx, name, {
    key: userId,
  });
  if (!ok) {
    const minutes = Math.max(1, Math.ceil(retryAfter / 60_000));
    fail(
      "RATE_LIMITED",
      `You're doing that too often. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
    );
  }
}
