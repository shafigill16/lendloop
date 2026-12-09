/// <reference types="vite/client" />
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import schema from "./schema";

// Every Convex module except the test files and helpers (anything named *.*.*).
// Written as a negated pattern: Vite 8's import.meta.glob matches nothing for the
// extglob form "./**/!(*.*.*)*.*s" that the convex-test docs use.
export const modules = {
  ...import.meta.glob(["./**/*.*s", "!./**/*.*.*"]),
  // Test-only functions (*.fixtures.ts) that the pattern above leaves out. `convex dev` skips
  // file names with two dots too, so they are loaded here and never deployed.
  ...import.meta.glob("./**/*.fixtures.ts"),
};

export function initTest() {
  const t = convexTest(schema, modules);
  // The rate limiter is a Convex component, so it has to be registered by hand.
  rateLimiterTest.register(t);
  return t;
}
