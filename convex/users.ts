import type { UserIdentity } from "convex/server";
import { mutation, query } from "./_generated/server";
import { fail } from "./lib/errors";
import { findUserByToken, getCurrentUser } from "./lib/functions";

const clean = (text: string | undefined) => text?.trim() || undefined;

// What the sign-in token says about the person. A token may carry no name, or no email at
// all (when the Clerk claims are not mapped), and the account still works.
function profileFrom(identity: UserIdentity) {
  const written = clean(identity.email);
  const fullName = clean(identity.name);
  // The whole name is for admins only, so it may fall back to the start of the email, as written.
  const name = fullName ?? clean(written?.split("@")[0]) ?? "Neighbour";
  // The first name is the only part of a name other members ever see, so it never comes from
  // the email: someone whose token carries no name shows as "Neighbour" rather than as the
  // front of their address.
  const firstName =
    clean(identity.givenName) ?? fullName?.split(/\s+/)[0] ?? "Neighbour";
  // Kept in lower case, so the operator finds an account by its address whatever capitals it was
  // written with.
  return { name, firstName, email: written?.toLowerCase() };
}

// Run by the app when someone has signed in: creates their row the first time, and keeps
// the name and email in step with the token after that. Role and trust are never touched
// here, so signing in again cannot change what a person is allowed to do.
export const store = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity === null) {
      fail("NOT_AUTHENTICATED", "Please sign in to continue.");
    }
    const profile = profileFrom(identity);
    const existing = await findUserByToken(ctx, identity.tokenIdentifier);
    if (existing === null) {
      return await ctx.db.insert("users", {
        tokenIdentifier: identity.tokenIdentifier,
        ...profile,
        role: "user",
        trustedLender: false,
      });
    }
    if (
      existing.name !== profile.name ||
      existing.firstName !== profile.firstName ||
      existing.email !== profile.email
    ) {
      // An undefined email removes the field, which is what a token without one means.
      await ctx.db.patch(existing._id, profile);
    }
    return existing._id;
  },
});

// Who the signed-in person is, for the header and for pages that need to know their role.
// null when signed out and also when users.store has not run yet, so a page can wait for
// it instead of showing an error right after sign-up. Never includes the email itself.
export const me = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (user === null) return null;
    return {
      _id: user._id,
      firstName: user.firstName,
      role: user.role,
      trustedLender: user.trustedLender,
      hasEmail: user.email !== undefined,
    };
  },
});
