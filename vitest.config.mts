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
        test: {
          name: "frontend",
          include: ["lib/**/*.test.ts", "components/**/*.test.tsx"],
          environment: "node",
        },
      },
    ],
  },
});
