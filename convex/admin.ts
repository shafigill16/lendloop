import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { writeAudit } from "./lib/audit";
import { LIMITS } from "./lib/constants";
import { fail } from "./lib/errors";
import { adminMutation, adminQuery } from "./lib/functions";
import { vLoanStatus } from "./lib/validators";
import { loanView } from "./loans";
import {
  cancelPendingRequests,
  isLive,
  toolSummary,
  type ToolSummary,
} from "./tools";

// Everything here is for admins only: each function is built with adminQuery or adminMutation,
// which refuse anyone else before the handler runs. Some of these show a whole name where a
// member would see only a first name, but none of them shows an email.

// A listing as an admin sees it: what a member sees, plus the owner's whole name and, once it has
// been taken down, when and why.
export type AdminTool = ToolSummary & {
  ownerName: string;
  removedAt?: number;
  removedReason?: string;
};

export type AdminUser = {
  _id: Id<"users">;
  name: string;
  firstName: string;
  role: "user" | "admin";
  trustedLender: boolean;
  // Listings that are still up. One that has been taken down no longer counts.
  listingCount: number;
};

// One line of the audit log.
export type AuditEntry = {
  _id: Id<"auditLog">;
  // When it was written, in milliseconds.
  at: number;
  actorName: string;
  action: string;
  targetType: "tool" | "user" | "loan";
  targetId: string;
  reason?: string;
};

// How many entries the audit log shows.
const AUDIT_LOG_SIZE = 100;

// The reason an admin gives for a removal, trimmed and checked against the limits. A call that
// skips the dialog gets the same answer as one that does not. Lengths count UTF-16 units, the way
// a browser's maxLength does.
function checkReason(reason: string): string {
  const text = reason.trim();
  if (text.length < LIMITS.reasonMin || text.length > LIMITS.reasonMax) {
    fail(
      "INVALID_INPUT",
      `The reason must be ${LIMITS.reasonMin} to ${LIMITS.reasonMax} characters.`,
    );
  }
  return text;
}

// Takes any listing down, with the reason. Unlike its owner, an admin does not have to wait for a
// loan that is out to come back: that loan stays as it is, so the lender can still mark it
// returned. Requests that are still waiting are called off, and each borrower is told.
export const removeListing = adminMutation({
  args: { toolId: v.id("tools"), reason: v.string() },
  handler: async (ctx, { toolId, reason }) => {
    const why = checkReason(reason);
    const tool = await ctx.db.get(toolId);
    if (tool === null) {
      fail("NOT_FOUND", "That listing doesn't exist.");
    }
    // Taking it down twice would overwrite who did it, when and why, and log a second removal.
    if (!isLive(tool)) {
      fail("CONFLICT", "That listing has already been removed.");
    }
    await cancelPendingRequests(ctx, tool._id);
    await ctx.db.patch(tool._id, {
      removedAt: Date.now(),
      removedBy: ctx.user._id,
      removedReason: why,
    });
    await writeAudit(ctx, {
      actorId: ctx.user._id,
      action: "tool.removed",
      targetType: "tool",
      targetId: tool._id,
      reason: why,
    });
    return null;
  },
});

// Every loan of every member, newest first, optionally one status. The admin is the viewer, so
// `isOwner` and `isBorrower` are only true on a loan the admin is on themselves.
export const loans = adminQuery({
  args: { status: v.optional(vLoanStatus) },
  handler: async (ctx, { status }) => {
    const rows =
      status === undefined
        ? await ctx.db.query("loans").order("desc").collect()
        : await ctx.db
            .query("loans")
            .withIndex("by_status", (q) => q.eq("status", status))
            .order("desc")
            .collect();
    return await Promise.all(rows.map((loan) => loanView(ctx, loan, ctx.user)));
  },
});

// Every listing, newest first. A removed one is left out unless the admin asks for it.
export const tools = adminQuery({
  args: { includeRemoved: v.optional(v.boolean()) },
  handler: async (ctx, { includeRemoved }): Promise<AdminTool[]> => {
    const rows = await ctx.db.query("tools").order("desc").collect();
    const shown = includeRemoved === true ? rows : rows.filter(isLive);
    return await Promise.all(
      shown.map(async (tool) => {
        const owner = await ctx.db.get(tool.ownerId);
        return {
          ...(await toolSummary(ctx, tool, ctx.user)),
          // A listing whose owner's row has been deleted still shows, under a neutral name,
          // instead of breaking the page.
          ownerName: owner?.name ?? "Neighbour",
          // Left out of what is sent when the listing is up: an undefined field is dropped.
          removedAt: tool.removedAt,
          removedReason: tool.removedReason,
        };
      }),
    );
  },
});

// Every member, newest sign-up first. No email, and nothing the app uses to recognise a sign-in.
export const users = adminQuery({
  args: {},
  handler: async (ctx): Promise<AdminUser[]> => {
    const [members, listings] = await Promise.all([
      ctx.db.query("users").order("desc").collect(),
      ctx.db.query("tools").collect(),
    ]);
    const listed = new Map<Id<"users">, number>();
    for (const tool of listings.filter(isLive)) {
      listed.set(tool.ownerId, (listed.get(tool.ownerId) ?? 0) + 1);
    }
    return members.map((member) => ({
      _id: member._id,
      name: member.name,
      firstName: member.firstName,
      role: member.role,
      trustedLender: member.trustedLender,
      listingCount: listed.get(member._id) ?? 0,
    }));
  },
});

// Marks a member as a Trusted Lender, or takes the badge away. Asking for what is already so
// changes nothing and logs nothing, so the log only holds changes that happened.
export const setTrusted = adminMutation({
  args: { userId: v.id("users"), trusted: v.boolean() },
  handler: async (ctx, { userId, trusted }) => {
    const member = await ctx.db.get(userId);
    if (member === null) {
      fail("NOT_FOUND", "That member doesn't exist.");
    }
    if (member.trustedLender === trusted) return null;
    await ctx.db.patch(member._id, { trustedLender: trusted });
    await writeAudit(ctx, {
      actorId: ctx.user._id,
      action: trusted ? "user.trusted" : "user.untrusted",
      targetType: "user",
      targetId: member._id,
    });
    return null;
  },
});

// The last 100 things an admin or the operator did, newest first.
export const auditLog = adminQuery({
  args: {},
  handler: async (ctx): Promise<AuditEntry[]> => {
    const rows = await ctx.db
      .query("auditLog")
      .order("desc")
      .take(AUDIT_LOG_SIZE);

    // Each actor is looked up once, however many entries they have.
    const actorIds = [
      ...new Set(rows.flatMap((row) => (row.actorId ? [row.actorId] : []))),
    ];
    const actors = new Map(
      await Promise.all(
        actorIds.map(async (id) => [id, await ctx.db.get(id)] as const),
      ),
    );

    return rows.map((row) => ({
      _id: row._id,
      at: row._creationTime,
      // No actor means an operator command: nobody was signed in. An account that has been
      // deleted since still shows, under a name that says so, instead of breaking the log.
      actorName:
        row.actorId === undefined
          ? "Operator"
          : (actors.get(row.actorId)?.name ?? "Unknown user"),
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      // Left out of what is sent when there was no reason: an undefined field is dropped.
      reason: row.reason,
    }));
  },
});
