import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { messageFrom } from "./error-message";

// Written out in full on purpose: this is the exact text people see.
const FALLBACK = "Something went wrong. Please try again.";

describe("messageFrom", () => {
  // The server refuses with ConvexError({ code, message }), and the message is written for people.
  test("shows the message the server sent", () => {
    const err = new ConvexError({ code: "CONFLICT", message: "Dates overlap" });
    expect(messageFrom(err)).toBe("Dates overlap");
  });

  // A network failure, a bug or an unexpected server error can carry internal details.
  test("never shows the text of any other error", () => {
    expect(messageFrom(new Error("x"))).toBe(FALLBACK);
    expect(messageFrom(new Error("[Request ID: 1a2b] Server Error"))).toBe(
      FALLBACK,
    );
  });

  test("does not trust an error that only looks like a ConvexError", () => {
    const lookalike = Object.assign(new Error("x"), {
      data: { message: "Dates overlap" },
    });
    expect(messageFrom(lookalike)).toBe(FALLBACK);
  });

  test("falls back when the ConvexError carries no usable message", () => {
    expect(messageFrom(new ConvexError("Dates overlap"))).toBe(FALLBACK);
    expect(messageFrom(new ConvexError({ code: "CONFLICT" }))).toBe(FALLBACK);
    expect(messageFrom(new ConvexError({ message: 42 }))).toBe(FALLBACK);
    expect(messageFrom(new ConvexError({ message: "" }))).toBe(FALLBACK);
    expect(messageFrom(new ConvexError({ message: "   " }))).toBe(FALLBACK);
    expect(messageFrom(new ConvexError(null))).toBe(FALLBACK);
  });

  test("falls back for a value that is not an error at all", () => {
    for (const thrown of [undefined, null, "oops", 404, { message: "nope" }]) {
      expect(messageFrom(thrown)).toBe(FALLBACK);
    }
  });
});
