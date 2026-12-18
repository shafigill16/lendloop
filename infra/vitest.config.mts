import { defineConfig } from "vitest/config";

// The infra tests run only from this folder (npm test in infra/). The app's own vitest config does
// not list this folder, so the two never mix.
export default defineConfig({
  test: {
    name: "infra",
    include: ["test/**/*.test.ts", "test/**/*.test.mjs"],
    environment: "node",
    // Staging the bundle asset and synthesizing the stack take a few seconds on a slow machine.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
