import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

export type AuditAction =
  | "tool.removed"
  | "user.trusted"
  | "user.untrusted"
  | "user.admin_granted"
  | "user.admin_revoked"
  | "automation.retried"
  | "automation.reminders_run"
  | "automation.paused"
  | "automation.resumed"
  | "reviewer.link_used";

// One row per change an admin or the operator makes to someone else's data, and one for each use
// of the reviewer link (convex/reviewer.ts). A change is written in the same mutation as the
// change, so the log can never miss one or show one that did not happen.
export async function writeAudit(
  ctx: MutationCtx,
  e: {
    // Left out for an operator command, which has no signed-in user behind it.
    actorId?: Id<"users">;
    action: AuditAction;
    targetType: "tool" | "user" | "loan" | "automation";
    targetId: string;
    reason?: string;
  },
): Promise<void> {
  await ctx.db.insert("auditLog", {
    actorId: e.actorId,
    action: e.action,
    targetType: e.targetType,
    targetId: e.targetId,
    reason: e.reason,
  });
}
