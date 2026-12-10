import { v } from "convex/values";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { writeAudit, type AuditAction } from "./lib/audit";
import { fail } from "./lib/errors";
import { releasePaused } from "./outbox";

// Commands for whoever runs the app, from the command line. They are internal functions, so
// nothing in the browser can call them:
//   npx convex run operator:grantAdmin '{"email":"ada@example.com"}'
//   npx convex run operator:revokeAdmin '{"email":"ada@example.com"}'
//   npx convex run operator:pauseNotifications
//   npx convex run operator:resumeNotifications

async function setRole(
  ctx: MutationCtx,
  email: string,
  role: "admin" | "user",
  action: AuditAction,
): Promise<void> {
  const typed = email.trim();
  // users.store keeps addresses in lower case, so the one typed here is looked up in lower case:
  // the capitals it is written with do not change who it belongs to.
  // unique() refuses if two rows ever share an email, rather than picking one to promote.
  const user = await ctx.db
    .query("users")
    .withIndex("by_email", (q) => q.eq("email", typed.toLowerCase()))
    .unique();
  if (user === null) {
    fail(
      "NOT_FOUND",
      `No one has signed up with ${typed}. They need to sign in once first.`,
    );
  }
  await ctx.db.patch(user._id, { role });
  // No actorId: no signed-in user is behind an operator command.
  await writeAudit(ctx, { action, targetType: "user", targetId: user._id });
}

export const grantAdmin = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    await setRole(ctx, email, "admin", "user.admin_granted");
  },
});

export const revokeAdmin = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    await setRole(ctx, email, "user", "user.admin_revoked");
  },
});

// The switch that holds every notification. It is one row, made the first time it is flipped.
async function setNotificationsPaused(
  ctx: MutationCtx,
  paused: boolean,
): Promise<void> {
  const settings = await ctx.db.query("automationSettings").first();
  if (settings === null) {
    await ctx.db.insert("automationSettings", { notificationsPaused: paused });
  } else {
    await ctx.db.patch(settings._id, { notificationsPaused: paused });
  }
}

// Holds every notification: each one that comes up to be sent is set aside as paused instead, until
// notifications are resumed. Nothing already sent is recalled.
export const pauseNotifications = internalMutation({
  args: {},
  handler: async (ctx) => {
    await setNotificationsPaused(ctx, true);
    // No actorId: no signed-in user is behind an operator command.
    await writeAudit(ctx, {
      action: "automation.paused",
      targetType: "automation",
      targetId: "notifications",
    });
  },
});

// Lifts the hold and sends what was set aside. The switch and the release are one transaction, so
// the sends it queues find the hold already gone.
export const resumeNotifications = internalMutation({
  args: {},
  handler: async (ctx) => {
    await setNotificationsPaused(ctx, false);
    await writeAudit(ctx, {
      action: "automation.resumed",
      targetType: "automation",
      targetId: "notifications",
    });
    await releasePaused(ctx);
  },
});
