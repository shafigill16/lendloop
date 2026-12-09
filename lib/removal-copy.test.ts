import { describe, expect, test } from "vitest";
import { removalDescription } from "./removal-copy";

describe("removalDescription", () => {
  test("says only that the listing comes down when nobody is waiting", () => {
    expect(removalDescription("Cordless drill", 0)).toBe(
      "Cordless drill will come down from the board. This can't be undone.",
    );
  });

  // One person asked: the words are for one person, not for "the people who asked".
  test("reads right for a single waiting request", () => {
    expect(removalDescription("Cordless drill", 1)).toBe(
      "Cordless drill will come down from the board. The request waiting on it will be called off, and the person who asked will be told. This can't be undone.",
    );
  });

  test.each([2, 3, 12])("reads right for %i waiting requests", (count) => {
    expect(removalDescription("Cordless drill", count)).toBe(
      `Cordless drill will come down from the board. The ${count} requests waiting on it will be called off, and the people who asked will be told. This can't be undone.`,
    );
  });

  test("keeps the tool's name as it is", () => {
    expect(removalDescription("Chef's knife (8\")", 1)).toContain(
      "Chef's knife (8\") will come down",
    );
  });

  test("never leaves a doubled or a missing space between the sentences", () => {
    for (const count of [0, 1, 2]) {
      const text = removalDescription("Saw", count);
      expect(text).not.toMatch(/ {2}/);
      expect(text).toMatch(/\. This can't be undone\.$/);
    }
  });
});
