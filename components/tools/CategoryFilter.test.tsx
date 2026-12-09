import { describe, expect, test } from "vitest";
import { CATEGORIES } from "@/convex/lib/constants";
import { parseCategory } from "./CategoryFilter";

describe("parseCategory", () => {
  test("knows each of the seven categories", () => {
    expect(CATEGORIES).toHaveLength(7);
    for (const category of CATEGORIES) {
      expect(parseCategory(category)).toBe(category);
    }
  });

  // The list query throws for a category it does not know, so these must read as "All".
  test("reads anything else as no category", () => {
    for (const value of [
      null,
      "",
      "all",
      "All",
      "POWER-TOOLS",
      "power tools",
      "power-tools ",
      "toString",
      "__proto__",
      "<script>",
    ]) {
      expect(parseCategory(value)).toBeUndefined();
    }
  });
});
