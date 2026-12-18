import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  checkReviewerRequest,
  isRealMoment,
  MAX_HORIZON_DAYS,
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

    // The code travels in a web address, so it has to survive one unchanged. A "+" is read back as
    // a space, and "/", "=", "%", "." and the rest are not for sure either, so a code may hold only
    // letters, digits, hyphens and underscores (hex, or base64url). One that does not is off, even
    // when the very same text is what was sent: it would only ever work by accident.
    test.each([
      ["a plus", `${"a".repeat(20)}+${"a".repeat(20)}`],
      ["a slash", `${"a".repeat(20)}/${"a".repeat(20)}`],
      ["an equals sign", `${"a".repeat(40)}=`],
      ["a space inside", `${"a".repeat(20)} ${"a".repeat(20)}`],
      ["a percent sign", `${"a".repeat(20)}%2B${"a".repeat(20)}`],
      ["a full stop", `${"a".repeat(20)}.${"a".repeat(20)}`],
      ["a tilde", `${"a".repeat(20)}~${"a".repeat(20)}`],
      ["a letter with an accent", `${"a".repeat(20)}é${"a".repeat(20)}`],
      ["a line break inside", `${"a".repeat(20)}\n${"a".repeat(20)}`],
    ])("when the code has %s in it", (_what, code) => {
      expect(check(code, { code })).toBe("off");
      expect(check("b".repeat(40), { code })).toBe("off");
    });

    test.each([
      ["hex", "0123456789abcdef".repeat(4)],
      ["base64url, with hyphens and underscores", "Ab-_Cd12".repeat(6)],
      ["capitals and digits", "ABCDEF0123456789".repeat(3)],
      ["hyphens only", "-".repeat(32)],
      ["underscores only", "_".repeat(32)],
    ])("not when the code is %s", (_what, code) => {
      expect(check(code, { code })).toBe("ok");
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

    // A date that is not on the calendar is not rolled on to another day, the way Date.parse does
    // (it reads 2026-02-30 as 2 March): a typo must not keep the link on, or end it, on some other
    // day than the one that was typed. Nor is "24:00", which is the next day's 00:00 written
    // another way.
    test.each([
      "2026-02-30T00:00:00Z",
      "2026-02-29T00:00:00Z", // 2026 is not a leap year
      "2026-04-31T12:00:00Z",
      "2026-06-31T12:00:00Z",
      "2026-12-00T12:00:00Z",
      "2026-12-32T12:00:00Z",
      "2026-00-10T12:00:00Z",
      "2026-13-10T12:00:00Z",
      "2026-12-25T24:00:00Z",
      "2026-12-25T23:60:00Z",
      "2026-12-25T23:59:60Z",
      "2026-12-25T10:00:00+24:00",
      "2026-12-25T10:00:00+05:60",
    ])("when the end date is not a real moment: %j", (expires) => {
      expect(check(CODE, { expires })).toBe("off");
    });

    test("not when it is a real one: the last day of a month, and 29 February in a leap year", () => {
      expect(check(CODE, { expires: "2026-12-31T23:59:59Z" })).toBe("ok");
      const earlyFebruary = new Date("2028-02-20T00:00:00Z");
      expect(check(CODE, { expires: "2028-02-29T12:00:00Z" }, earlyFebruary)).toBe("ok");
      expect(check(CODE, { expires: "2028-02-30T12:00:00Z" }, earlyFebruary)).toBe("off");
    });

    test("wins over expired and wrong", () => {
      const after = new Date(ENDS_MS + 1000);
      expect(check("b".repeat(40), { userId: undefined }, after)).toBe("off");
    });
  });

  // A link is meant to be short-lived, so one that ends further than this from now is taken for a
  // mistake (a year typed as 2036, a date left at its far-future default) and counts as off.
  describe("the horizon", () => {
    const DAY = 86_400_000;
    const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

    test("is 90 days", () => {
      expect(MAX_HORIZON_DAYS).toBe(90);
    });

    test("allows an end date exactly 90 days from now, and not a millisecond more", () => {
      expect(check(CODE, { expires: at(90 * DAY) })).toBe("ok");
      expect(check(CODE, { expires: at(90 * DAY + 1) })).toBe("off");
    });

    test.each(["2027-06-01T00:00:00Z", "2030-01-01T00:00:00Z", "9999-12-31T23:59:59Z"])(
      "makes a link that ends further out than that off: %s",
      (expires) => {
        expect(check(CODE, { expires })).toBe("off");
      },
    );

    test("is measured from now, so a link set a little too far out comes into range as time passes", () => {
      const expires = at(91 * DAY);
      expect(check(CODE, { expires })).toBe("off");
      expect(check(CODE, { expires }, new Date(NOW.getTime() + DAY))).toBe("ok");
    });

    test("gives the same answer to a wrong code: off, not wrong", () => {
      expect(check("b".repeat(40), { expires: at(91 * DAY) })).toBe("off");
    });

    test("does not touch an end date in the past: that is still expired", () => {
      expect(check(CODE, { expires: at(-DAY) })).toBe("expired");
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

// Whether what was typed is a moment that exists, decided here and not left to Date.parse, which
// rolls 30 February on to 2 March and 24:00 on to the next day. Each rule is pinned on its own.
describe("isRealMoment", () => {
  test.each([
    "2026-12-31T23:59:59Z",
    "2026-12-31T23:59Z",
    "2026-12-25T10:00:00.123456Z",
    "2026-12-25T10:00:00+05:00",
    "2026-12-25T10:00:00-11:30",
    "2026-12-25T10:00:00+23:59",
    "2026-01-31T00:00:00Z",
    "2026-04-30T00:00:00Z",
    "2026-02-28T00:00:00Z",
    "2028-02-29T00:00:00Z", // a leap year
    "2000-02-29T00:00:00Z", // every 400th year is one
  ])("accepts %s", (text) => {
    expect(isRealMoment(text)).toBe(true);
  });

  test.each([
    ["a month of 0", "2026-00-10T00:00:00Z"],
    ["a month of 13", "2026-13-10T00:00:00Z"],
    ["a day of 0", "2026-12-00T00:00:00Z"],
    ["a day of 32", "2026-12-32T00:00:00Z"],
    ["31 April", "2026-04-31T00:00:00Z"],
    ["30 February", "2026-02-30T00:00:00Z"],
    ["29 February of a year that is not a leap year", "2026-02-29T00:00:00Z"],
    ["29 February of a century that is not a leap year", "2100-02-29T00:00:00Z"],
    ["an hour of 24", "2026-12-25T24:00:00Z"],
    ["a minute of 60", "2026-12-25T23:60:00Z"],
    ["a second of 60", "2026-12-25T23:59:60Z"],
    ["a zone of 24 hours", "2026-12-25T10:00:00+24:00"],
    ["a zone of 60 minutes", "2026-12-25T10:00:00+05:60"],
    ["a date with no time", "2026-12-25"],
    ["a time with no zone", "2026-12-25T10:00:00"],
    ["words", "tomorrow"],
    ["nothing", ""],
  ])("refuses %s", (_what, text) => {
    expect(isRealMoment(text)).toBe(false);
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
