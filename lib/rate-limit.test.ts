import { describe, expect, test } from "vitest";
import { clientAddress, createRateLimiter } from "./rate-limit";

describe("createRateLimiter", () => {
  const minute = 60_000;
  const limiter = (maxKeys = 100) =>
    createRateLimiter({ limit: 3, windowMs: minute, maxKeys });

  test("lets a key through up to the limit within the window, then refuses", () => {
    const l = limiter();
    expect([0, 1, 2].map((t) => l.allow("a", t))).toEqual([true, true, true]);
    expect(l.allow("a", 3)).toBe(false);
    expect(l.allow("a", minute - 1)).toBe(false);
  });

  test("counts each key on its own", () => {
    const l = limiter();
    for (const t of [0, 1, 2]) l.allow("a", t);
    expect(l.allow("a", 3)).toBe(false);
    expect(l.allow("b", 3)).toBe(true);
  });

  test("lets a use go once it is a whole window old, one use at a time", () => {
    const l = limiter();
    for (const t of [0, 10, 20]) l.allow("a", t);
    // Still inside the window of the first use.
    expect(l.allow("a", minute - 1)).toBe(false);
    // The first use is a window old now; the other two are not.
    expect(l.allow("a", minute)).toBe(true);
    expect(l.allow("a", minute + 1)).toBe(false);
    expect(l.allow("a", minute + 10)).toBe(true);
  });

  test("does not count a refusal as a use, so being refused does not keep a key out", () => {
    const l = limiter();
    for (const t of [0, 1, 2]) l.allow("a", t);
    for (let t = 3; t < 50; t++) expect(l.allow("a", t)).toBe(false);
    expect(l.allow("a", minute)).toBe(true);
  });

  test("keeps no more keys than it was given, dropping ones that have gone quiet first", () => {
    const l = limiter(2);
    l.allow("a", 0);
    l.allow("b", 1);
    expect(l.size()).toBe(2);
    // Both are over a window old by now, so they go when a third key arrives.
    l.allow("c", minute + 5);
    expect(l.size()).toBe(1);
  });

  test("when every key is recent, forgets the one that came first", () => {
    const l = limiter(2);
    for (const t of [0, 1, 2]) l.allow("a", t);
    l.allow("b", 3);
    l.allow("c", 4);
    expect(l.size()).toBe(2);
    // "a" was forgotten, so it starts again: this is a limit that is best effort, not exact.
    expect(l.allow("a", 5)).toBe(true);
    // "c" was not.
    for (const t of [6, 7]) l.allow("c", t);
    expect(l.allow("c", 8)).toBe(false);
  });

  test("never grows past its bound however many keys come", () => {
    const l = limiter(50);
    for (let i = 0; i < 5_000; i++) l.allow(`key-${i}`, i);
    expect(l.size()).toBeLessThanOrEqual(50);
  });
});

describe("clientAddress", () => {
  const headers = (init: Record<string, string>) => new Headers(init);

  test("is the first address in x-forwarded-for", () => {
    expect(
      clientAddress(headers({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" })),
    ).toBe("203.0.113.7");
  });

  test("ignores spaces around it", () => {
    expect(clientAddress(headers({ "x-forwarded-for": "  203.0.113.7  " }))).toBe(
      "203.0.113.7",
    );
  });

  test("falls back to x-real-ip", () => {
    expect(clientAddress(headers({ "x-real-ip": "203.0.113.8" }))).toBe(
      "203.0.113.8",
    );
    expect(
      clientAddress(headers({ "x-forwarded-for": "", "x-real-ip": "203.0.113.8" })),
    ).toBe("203.0.113.8");
  });

  test("is one shared name when the request says nothing", () => {
    expect(clientAddress(headers({}))).toBe("unknown");
  });

  test("cuts a very long value short, so what is kept per address stays small", () => {
    expect(
      clientAddress(headers({ "x-forwarded-for": "9".repeat(10_000) })).length,
    ).toBeLessThanOrEqual(64);
  });
});
