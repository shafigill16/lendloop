import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  checkReviewerRequest,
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

  // The route uses the user id as it comes back from here, so it must already be clean.
  test("hands each one back without the spaces and line breaks around it", () => {
    expect(
      readReviewerEnv({
        REVIEWER_LINK_CODE: `  ${CODE}\n`,
        REVIEWER_LINK_EXPIRES: ` ${ENDS}\r\n`,
        REVIEWER_USER_ID: "\tuser_demo ",
      }),
    ).toEqual({ code: CODE, expires: ENDS, userId: "user_demo" });
  });

  test("counts one that is only spaces as not set", () => {
    const strict = readReviewerEnv({
      REVIEWER_LINK_CODE: "   ",
      REVIEWER_LINK_EXPIRES: "\n",
      REVIEWER_USER_ID: "",
    });
    expect(strict.code).toBeUndefined();
    expect(strict.expires).toBeUndefined();
    expect(strict.userId).toBeUndefined();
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
