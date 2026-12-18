import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  checkReviewerRequest,
  clientAddress,
  createRateLimiter,
  readReviewerEnv,
  type ReviewerEnv,
} from "./reviewer-link";

// What reached crypto.timingSafeEqual, so the tests can say what is compared and that it always is.
const compared = vi.hoisted(() => ({ calls: [] as Array<[Buffer, Buffer]> }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    timingSafeEqual: (a: Buffer, b: Buffer) => {
      compared.calls.push([Buffer.from(a), Buffer.from(b)]);
      return actual.timingSafeEqual(a, b);
    },
  };
});

// Obviously fake values (repeated letters), so nothing here can be taken for a real secret.
const CODE = "a".repeat(40);
const ENDS = "2026-12-25T00:00:00.000Z";
const ENDS_MS = Date.parse(ENDS);
const NOW = new Date("2026-12-20T12:00:00.000Z");
const ENV: ReviewerEnv = { code: CODE, expires: ENDS, userId: "user_demo" };

// One request: the code that was sent, what the variables hold, and the time.
function check(
  sent: string | null,
  env: Partial<ReviewerEnv> = {},
  now: Date = NOW,
) {
  return checkReviewerRequest({ code: sent, env: { ...ENV, ...env }, now });
}

describe("checkReviewerRequest", () => {
  test("is ok for the right code while the link is on and has not ended", () => {
    expect(check(CODE)).toBe("ok");
  });

  describe("off", () => {
    test.each([
      ["no code is set", { code: undefined }],
      ["the code is empty", { code: "" }],
      ["the code is only spaces", { code: " ".repeat(40) }],
      ["no end date is set", { expires: undefined }],
      ["the end date is empty", { expires: "" }],
      ["no user id is set", { userId: undefined }],
      ["the user id is empty", { userId: "" }],
      ["the user id is only spaces", { userId: "   " }],
    ])("when %s", (_what, env) => {
      expect(check(CODE, env)).toBe("off");
    });

    test("when the code is 31 characters, even if that is the code that was sent", () => {
      const short = "a".repeat(31);
      expect(check(short, { code: short })).toBe("off");
    });

    test("not when the code is exactly 32 characters", () => {
      const enough = "a".repeat(32);
      expect(check(enough, { code: enough })).toBe("ok");
    });

    // A link that cannot be read is not guessed at: it is off. That includes a date with no
    // time and a time with no zone, which would mean a different moment on each machine.
    test.each([
      "not a date",
      "tomorrow",
      "2026-12-25",
      "2026-12-25T00:00:00",
      "2026-13-45T00:00:00Z",
      "2026-12-25T25:00:00Z",
      "1766620800000",
      "Fri, 25 Dec 2026 00:00:00 GMT",
    ])("when the end date cannot be read: %j", (expires) => {
      expect(check(CODE, { expires })).toBe("off");
    });

    test("wins over expired and wrong", () => {
      const after = new Date(ENDS_MS + 1000);
      expect(check("b".repeat(40), { userId: undefined }, after)).toBe("off");
    });
  });

  describe("expired", () => {
    test("when now is the end date: the link ends at that moment", () => {
      expect(check(CODE, {}, new Date(ENDS))).toBe("expired");
    });

    test("not one millisecond earlier", () => {
      expect(check(CODE, {}, new Date(ENDS_MS - 1))).toBe("ok");
    });

    test("when now is after the end date", () => {
      expect(check(CODE, {}, new Date(ENDS_MS + 1))).toBe("expired");
      expect(check(CODE, {}, new Date("2030-01-01T00:00:00Z"))).toBe("expired");
    });

    test("reads the end date as one moment, whatever offset it is written with", () => {
      // 05:00 at UTC+5 is midnight UTC.
      const expires = "2026-12-25T05:00:00+05:00";
      expect(check(CODE, { expires }, new Date(ENDS_MS - 1))).toBe("ok");
      expect(check(CODE, { expires }, new Date(ENDS))).toBe("expired");
    });

    test("when the time itself is not a valid date, and never ok", () => {
      expect(check(CODE, {}, new Date(Number.NaN))).toBe("expired");
    });

    test("is said before wrong", () => {
      expect(check("b".repeat(40), {}, new Date(ENDS))).toBe("expired");
    });
  });

  describe("wrong", () => {
    test.each([
      ["a shorter code", "a".repeat(39)],
      ["a longer code", "a".repeat(41)],
      ["a code of the same length", "b".repeat(40)],
      ["a code that differs only in its last character", `${"a".repeat(39)}b`],
      ["a code that differs only in its first character", `b${"a".repeat(39)}`],
      ["the right code in capitals", "A".repeat(40)],
      ["the right code with a space in front", ` ${CODE}`],
      ["the right code with a space after it", `${CODE} `],
      ["the right code twice", CODE + CODE],
      ["an empty code", ""],
      ["no code at all", null],
      ["a code that is not plain text", "\u0000\ud800\u{1f600}"],
    ])("for %s", (_what, sent) => {
      expect(check(sent)).toBe("wrong");
    });

    test("for a very long code, without throwing", () => {
      expect(check("a".repeat(200_000))).toBe("wrong");
    });
  });

  // The variables are pasted into a dashboard, where a stray space or line break goes unseen.
  describe("the variables", () => {
    test("ignore spaces and line breaks around them", () => {
      const env = {
        code: `  ${CODE}\n`,
        expires: ` ${ENDS}\r\n`,
        userId: "\tuser_demo ",
      };
      expect(check(CODE, env)).toBe("ok");
    });

    test("count the code without those spaces, so 31 characters and a space is still too short", () => {
      const short = "a".repeat(31);
      expect(check(short, { code: `${short} ` })).toBe("off");
    });

    test("leave the code that was sent alone: it is what the address said", () => {
      expect(check(` ${CODE}`)).toBe("wrong");
    });
  });

  // The two codes are never compared as text. Each is hashed first, so both sides are 32 bytes
  // whatever was sent, and one call to crypto.timingSafeEqual answers every request, switched off
  // or not, so no answer is quicker to give than another.
  describe("the comparison", () => {
    beforeEach(() => {
      compared.calls.length = 0;
    });

    test.each([
      ["an ok request", () => check(CODE)],
      ["a wrong code of the same length", () => check("b".repeat(40))],
      ["a code of another length", () => check("a")],
      ["a very long code", () => check("a".repeat(100_000))],
      ["no code", () => check(null)],
      ["a link that is off", () => check(CODE, { code: undefined })],
      ["a link that has ended", () => check(CODE, {}, new Date(ENDS))],
    ])("is made once, on two digests of the same length, for %s", (_what, run) => {
      run();
      expect(compared.calls).toHaveLength(1);
      const [sent, configured] = compared.calls[0];
      expect(sent.length).toBe(32);
      expect(configured.length).toBe(32);
    });

    test("never puts either code itself into the comparison", () => {
      check(CODE);
      const [sent, configured] = compared.calls[0];
      expect(sent.equals(Buffer.from(CODE))).toBe(false);
      expect(configured.equals(Buffer.from(CODE))).toBe(false);
    });

    test("finds the same digest for the same code, and another for a code one letter off", () => {
      check(CODE);
      check(CODE);
      check(`${"a".repeat(39)}b`);
      const [first, second, third] = compared.calls;
      expect(first[0].equals(second[0])).toBe(true);
      expect(first[0].equals(first[1])).toBe(true);
      expect(third[0].equals(third[1])).toBe(false);
    });
  });
});

describe("readReviewerEnv", () => {
  test("reads the three variables by name", () => {
    expect(
      readReviewerEnv({
        REVIEWER_LINK_CODE: "c",
        REVIEWER_LINK_EXPIRES: "e",
        REVIEWER_USER_ID: "u",
        UNRELATED: "x",
      }),
    ).toEqual({ code: "c", expires: "e", userId: "u" });
  });

  test("leaves out what is not set", () => {
    expect(readReviewerEnv({})).toEqual({
      code: undefined,
      expires: undefined,
      userId: undefined,
    });
  });

  test("reads process.env when it is not given anything", () => {
    vi.stubEnv("REVIEWER_LINK_CODE", "from-the-process");
    try {
      expect(readReviewerEnv().code).toBe("from-the-process");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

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
