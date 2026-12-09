import {
  adminMutation,
  adminQuery,
  userMutation,
  userQuery,
} from "./functions";

// Test-only: one function per wrapper, so functions.test.ts can call each the way the app
// does. Never deployed, because `convex dev` skips file names with two dots. The tests
// load this file through test.setup.ts and call the functions by name.
export const probeUserQuery = userQuery({
  args: {},
  handler: async (ctx) => ctx.user._id,
});

export const probeUserMutation = userMutation({
  args: {},
  handler: async (ctx) => ctx.user._id,
});

export const probeAdminQuery = adminQuery({
  args: {},
  handler: async (ctx) => ctx.user._id,
});

export const probeAdminMutation = adminMutation({
  args: {},
  handler: async (ctx) => ctx.user._id,
});
