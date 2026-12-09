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
          include: ["lib/**/*.test.ts", "components/**/*.test.tsx"],
          environment: "node",
        },
      },
    ],
  },
});
