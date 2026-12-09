/// <reference types="vite/client" />
import { convexTest } from "convex-test";

// Every Convex module except the test files and helpers (anything named *.*.*).
// Written as a negated pattern: Vite 8's import.meta.glob matches nothing for the
// extglob form "./**/!(*.*.*)*.*s" that the convex-test docs use.
export const modules = import.meta.glob(["./**/*.*s", "!./**/*.*.*"]);

// No schema yet: once convex/schema.ts exists, pass it as the first argument.
export function initTest() {
  return convexTest(undefined, modules);
}
