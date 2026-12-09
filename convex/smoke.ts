import { query } from "./_generated/server";

// Temporary: proves the toolchain runs end to end. Deleted once real functions exist.
export const ping = query({
  args: {},
  handler: async () => "pong",
});
