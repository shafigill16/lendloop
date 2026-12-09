import {
  customCtx,
  customMutation,
  customQuery,
} from "convex-helpers/server/customFunctions";
import type { Doc } from "../_generated/dataModel";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { fail } from "./errors";

// Every public function except users.store, users.me and tools.listPublic is built with one of
// the four wrappers at the bottom of this file (architecture.test.ts holds the list). The
// wrapper checks who is calling before the handler runs, and hands the handler `ctx.user`.

// The row for one sign-in. users.store keeps it to one row per sign-in.
export async function findUserByToken(
  ctx: QueryCtx,
  tokenIdentifier: string,
): Promise<Doc<"users"> | null> {
  return await ctx.db
    .query("users")
    .withIndex("by_token", (q) => q.eq("tokenIdentifier", tokenIdentifier))
    .unique();
}

// null when signed out, and also when signed in but users.store has not run yet.
export async function getCurrentUser(
  ctx: QueryCtx,
): Promise<Doc<"users"> | null> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) return null;
  return await findUserByToken(ctx, identity.tokenIdentifier);
}

// Unlike getCurrentUser, says which of the two it was, so the page can tell the person to
// sign in, or wait a moment while the account is set up.
async function requireUser(ctx: QueryCtx): Promise<Doc<"users">> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) {
    fail("NOT_AUTHENTICATED", "Please sign in to continue.");
  }
  const user = await findUserByToken(ctx, identity.tokenIdentifier);
  if (user === null) {
    fail(
      "USER_NOT_STORED",
      "Your account is still being set up. Try again in a moment.",
    );
  }
  return user;
}

async function requireAdmin(ctx: QueryCtx): Promise<Doc<"users">> {
  const user = await requireUser(ctx);
  if (user.role !== "admin") {
    fail("FORBIDDEN", "Only an admin can do this.");
  }
  return user;
}

// Signed in and stored.
export const userQuery = customQuery(
  query,
  customCtx(async (ctx: QueryCtx) => ({ user: await requireUser(ctx) })),
);
export const userMutation = customMutation(
  mutation,
  customCtx(async (ctx: MutationCtx) => ({ user: await requireUser(ctx) })),
);

// Signed in, stored, and an admin.
export const adminQuery = customQuery(
  query,
  customCtx(async (ctx: QueryCtx) => ({ user: await requireAdmin(ctx) })),
);
export const adminMutation = customMutation(
  mutation,
  customCtx(async (ctx: MutationCtx) => ({ user: await requireAdmin(ctx) })),
);
