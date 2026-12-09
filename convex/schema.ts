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

  // One row per notification about a loan, kept with its delivery status.
  outbox: defineTable({
    eventId: v.string(),
    type: vLoanEventType,
    loanId: v.id("loans"),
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
  })
    .index("by_status", ["status"])
    .index("by_event", ["eventId"])
    .index("by_loan", ["loanId"]),

  auditLog: defineTable({
    // Absent when the change came from an operator command, not from a signed-in user.
    actorId: v.optional(v.id("users")),
    action: v.string(),
    targetType: v.union(
      v.literal("tool"),
      v.literal("user"),
      v.literal("loan"),
    ),
    targetId: v.string(),
    reason: v.optional(v.string()),
  }),
});
