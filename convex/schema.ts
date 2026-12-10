import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  vCategory,
  vCondition,
  vLoanEventType,
  vLoanStatus,
} from "./lib/validators";

export default defineSchema({
  users: defineTable({
    tokenIdentifier: v.string(),
    name: v.string(),
    // The only part of a name other members ever see.
    firstName: v.string(),
    // Left out when the sign-in identity carries no email claim. Kept in lower case.
    email: v.optional(v.string()),
    role: v.union(v.literal("user"), v.literal("admin")),
    trustedLender: v.boolean(),
  })
    .index("by_token", ["tokenIdentifier"])
    .index("by_email", ["email"]),

  tools: defineTable({
    ownerId: v.id("users"),
    name: v.string(),
    category: vCategory,
    condition: vCondition,
    description: v.string(),
    // A removed listing is kept, not deleted, so the loans on it still make sense.
    removedAt: v.optional(v.number()),
    removedBy: v.optional(v.id("users")),
    removedReason: v.optional(v.string()),
  })
    .index("by_owner", ["ownerId"])
    .index("by_category", ["category"]),

  loans: defineTable({
    toolId: v.id("tools"),
    ownerId: v.id("users"),
    borrowerId: v.id("users"),
    // YYYY-MM-DD in UTC; the end date is the last day of the loan.
    startDate: v.string(),
    endDate: v.string(),
    status: vLoanStatus,
    decidedAt: v.optional(v.number()),
    returnedAt: v.optional(v.number()),
    // When the borrower cancelled the request or booking, or the owner called the booking off.
    cancelledAt: v.optional(v.number()),
  })
    .index("by_tool_status", ["toolId", "status"])
    .index("by_borrower", ["borrowerId"])
    .index("by_owner", ["ownerId"])
    .index("by_status", ["status"]),

  // One row per notification, kept with its delivery status. Most are about a loan; the notice that
  // an admin took a listing down is about the listing alone, so it has no loan.
  outbox: defineTable({
    eventId: v.string(),
    type: vLoanEventType,
    loanId: v.optional(v.id("loans")),
    // On every row queued from now on. Rows queued before it existed have none, and the tool is
    // found through their loan instead.
    toolId: v.optional(v.id("tools")),
    recipientId: v.id("users"),
    status: v.union(
      v.literal("pending"),
      v.literal("delivered"),
      v.literal("failed"),
      v.literal("paused"),
      v.literal("skipped"),
    ),
    attempts: v.number(),
    lastError: v.optional(v.string()),
    // When the next attempt is due, and when the last one was made.
    nextAttemptAt: v.optional(v.number()),
    lastAttemptAt: v.optional(v.number()),
    deliveredAt: v.optional(v.number()),
    // When n8n first reported how the email went, sent or failed. An email that was handed to n8n
    // and has none a while later is one n8n may have lost (see `health`). Rows from before it existed
    // have none, and it goes when an admin sends the email again.
    reportedAt: v.optional(v.number()),
    // Why the row was left unsent on purpose.
    skipReason: v.optional(
      v.union(
        v.literal("seed_user"),
        v.literal("no_email"),
        v.literal("daily_limit"),
      ),
    ),
    // How many times an admin has sent the row again.
    retries: v.optional(v.number()),
  })
    .index("by_status", ["status"])
    .index("by_event", ["eventId"])
    .index("by_loan", ["loanId"]),

  // What the automation reports back about each email: one row for a notification from the outbox,
  // one for a reminder. Kept so a loan's page and the admin can show what went out and what did not.
  automationEvents: defineTable({
    key: v.string(),
    kind: v.union(v.literal("notification"), v.literal("reminder")),
    loanId: v.optional(v.id("loans")),
    outboxId: v.optional(v.id("outbox")),
    recipientId: v.optional(v.id("users")),
    outcome: v.union(v.literal("sent"), v.literal("failed")),
    error: v.optional(v.string()),
  })
    .index("by_key", ["key"])
    .index("by_loan", ["loanId"])
    .index("by_kind", ["kind"]),

  // A run of an n8n workflow that failed, as its error workflow reports it.
  automationFailures: defineTable({
    executionId: v.string(),
    workflow: v.string(),
    node: v.optional(v.string()),
    message: v.string(),
  }).index("by_execution", ["executionId"]),

  // How many emails have gone out on each UTC day, counted here so the daily cap does not depend
  // on anything n8n keeps.
  emailDays: defineTable({
    day: v.string(),
    count: v.number(),
  }).index("by_day", ["day"]),

  // The switches an admin can flip. At most one row; with none, nothing is paused.
  automationSettings: defineTable({
    notificationsPaused: v.boolean(),
  }),

  auditLog: defineTable({
    // Absent when the change came from an operator command, not from a signed-in user.
    actorId: v.optional(v.id("users")),
    action: v.string(),
    targetType: v.union(
      v.literal("tool"),
      v.literal("user"),
      v.literal("loan"),
      v.literal("automation"),
    ),
    targetId: v.string(),
    reason: v.optional(v.string()),
  }),
});
