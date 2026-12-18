import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "convex",
          include: ["convex/**/*.test.ts"],
          environment: "edge-runtime",
          server: { deps: { inline: ["convex-test"] } },
        },
      },
      {
        // Lets tests import through the "@/" alias that tsconfig.json defines.
        resolve: { tsconfigPaths: true },
        test: {
          name: "frontend",
          include: [
            "lib/**/*.test.ts",
            "components/**/*.test.tsx",
            // Route handlers and pages, which are not under lib/ or components/.
            "app/**/*.test.{ts,tsx}",
          ],
          environment: "node",
        },
      },
      {
        // The setup script for n8n, the check on its exported workflows, and the tests of the
        // workflows themselves. They run in plain Node.
        test: {
          name: "tools",
          include: ["scripts/**/*.test.mjs", "n8n/**/*.test.ts"],
          environment: "node",
        },
      },
    ],
  },
});
