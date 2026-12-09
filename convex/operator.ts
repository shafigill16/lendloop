import { v } from "convex/values";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { writeAudit, type AuditAction } from "./lib/audit";
import { fail } from "./lib/errors";

// Commands for whoever runs the app, from the command line. They are internal functions, so
// nothing in the browser can call them:
//   npx convex run operator:grantAdmin '{"email":"ada@example.com"}'
//   npx convex run operator:revokeAdmin '{"email":"ada@example.com"}'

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
