import { describe, expect, test } from "vitest";
import vectors from "../../n8n/signing-vectors.json";
import {
  MAX_SKEW_SECONDS,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  canonicalString,
  isSecretConfigured,
  sign,
  signedHeaders,
  verify,
} from "./signing";

// The shared vectors were computed once with Node's own HMAC, so they check this code against a
// second implementation, and the tests for the n8n side read the same file. The secret in it is
// "ab" repeated 32 times: 64 lowercase hex digits, as a real one has, but with next to no entropy,
// so a secret scanner does not take it for a real key. Keep any secret written into these tests
// that way too.
const SECRET = vectors.secret;
// Another secret of the same kind, for the tests that need one that does not match.
const OTHER_SECRET = "cd".repeat(32);
const [POST_VECTOR, GET_VECTOR] = vectors.cases;

// The 64 hex digits of the first vector's signature, without the "v1=".
const HEX = POST_VECTOR.signature.slice(3);

// The clock reading, in milliseconds, at the moment the vectors were signed.
const SIGNED_AT = POST_VECTOR.timestamp * 1000;
const seconds = (n: number) => n * 1000;

// A request as the receiving side gets it, with the two headers as text. It starts out as the
// first vector; `change` swaps in whatever a test is about.
type Received = Parameters<typeof verify>[1];
function received(change: Partial<Received> = {}): Received {
  return {
    method: POST_VECTOR.method,
    path: POST_VECTOR.path,
    body: POST_VECTOR.body,
    timestamp: String(POST_VECTOR.timestamp),
    signature: POST_VECTOR.signature,
    ...change,
  };
}

const refused = (reason: string) => ({ ok: false, reason });

test("the headers and the window are the agreed ones", () => {
  expect(TIMESTAMP_HEADER).toBe("x-lendloop-timestamp");
  expect(SIGNATURE_HEADER).toBe("x-lendloop-signature");
  expect(MAX_SKEW_SECONDS).toBe(300);
});

describe("canonicalString", () => {
  test("is the timestamp, method, path and body, one to a line", () => {
    expect(
      canonicalString({
        method: "POST",
        path: "/a?b=1&c=2",
        body: '{"x":1}',
        timestamp: 1796860800,
      }),
    ).toBe('1796860800\nPOST\n/a?b=1&c=2\n{"x":1}');
  });

  test("upper-cases the method and changes nothing else", () => {
    expect(
      canonicalString({
        method: "pOst",
        path: "/Mixed/Case?Q=a b",
        body: "Line one\nline TWO ",
        timestamp: 7,
      }),
    ).toBe("7\nPOST\n/Mixed/Case?Q=a b\nLine one\nline TWO ");
  });

  test("ends after the last newline when there is no body", () => {
    expect(
      canonicalString({
        method: "GET",
        path: "/automation/overdue",
        body: "",
        timestamp: 1796860800,
      }),
    ).toBe("1796860800\nGET\n/automation/overdue\n");
  });
});

describe("isSecretConfigured", () => {
  test("accepts exactly 64 lowercase hex digits", () => {
    expect(isSecretConfigured(SECRET)).toBe(true);
    expect(isSecretConfigured("0".repeat(64))).toBe(true);
    expect(isSecretConfigured("f".repeat(64))).toBe(true);
  });

  test("refuses anything else", () => {
    const sixtyFour = "a".repeat(64);
    for (const secret of [
      undefined,
      "",
      "a".repeat(63),
      "a".repeat(65),
      sixtyFour.toUpperCase(),
      `${"a".repeat(63)}g`,
      `${sixtyFour}\n`,
      ` ${sixtyFour}`,
      `0x${"a".repeat(62)}`,
    ]) {
      expect(isSecretConfigured(secret), `secret ${JSON.stringify(secret)}`).toBe(false);
    }
  });
});

test("sign matches every shared vector", async () => {
  // Three were agreed. A file emptied by mistake must not pass by having nothing to loop over.
  expect(vectors.cases.length).toBeGreaterThanOrEqual(3);
  for (const c of vectors.cases) {
    expect(await sign(vectors.secret, c), `${c.method} ${c.path}`).toBe(c.signature);
  }
});

describe("sign", () => {
  test("signs the method in any case alike", async () => {
    const lower = await sign(SECRET, { ...POST_VECTOR, method: "post" });
    expect(lower).toBe(POST_VECTOR.signature);
  });

  test("gives another secret another signature, in the same shape", async () => {
    const other = await sign(OTHER_SECRET, POST_VECTOR);
    expect(other).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(other).not.toBe(POST_VECTOR.signature);
  });
});

test("verify accepts a good signature at the edge of the window", async () => {
  for (const c of vectors.cases) {
    const request = {
      method: c.method,
      path: c.path,
      body: c.body,
      timestamp: String(c.timestamp),
      signature: c.signature,
    };
    const signedAt = seconds(c.timestamp);
    // On the dot, and exactly 300 seconds after or before it was signed.
    for (const now of [signedAt, signedAt + seconds(300), signedAt - seconds(300)]) {
      expect(
        await verify(SECRET, request, now),
        `${c.method} ${c.path} read ${now - signedAt} ms after it was signed`,
      ).toEqual({ ok: true });
    }
  }
});

test("verify takes the method in any case", async () => {
  expect(await verify(SECRET, received({ method: "post" }), SIGNED_AT)).toEqual({ ok: true });
});

describe("verify refuses", () => {
  type Row = { what: string; change?: Partial<Received>; secret?: string };

  test.each<Row>([
    {
      what: "a body changed by one byte",
      change: { body: POST_VECTOR.body.replace("Drill", "Drilk") },
    },
    {
      what: "another path",
      change: { path: "/webhook/lendloop-run-reminders" },
    },
    {
      what: "a query string added to the path",
      change: { path: `${POST_VECTOR.path}?x=1` },
    },
    {
      what: "a request signed as GET and sent as POST",
      change: {
        method: "POST",
        path: GET_VECTOR.path,
        body: GET_VECTOR.body,
        signature: GET_VECTOR.signature,
      },
    },
    {
      what: "a timestamp one second off the one that was signed",
      change: { timestamp: String(POST_VECTOR.timestamp + 1) },
    },
    {
      what: "another request's signature",
      change: { signature: GET_VECTOR.signature },
    },
    {
      what: "a signature with its last digit changed",
      // To a different digit whatever the last one is, so the row cannot quietly stop testing.
      change: { signature: POST_VECTOR.signature.replace(/.$/, (d) => (d === "0" ? "1" : "0")) },
    },
    {
      what: "another secret",
      secret: OTHER_SECRET,
    },
  ])("$what: mismatch", async ({ change, secret }) => {
    expect(await verify(secret ?? SECRET, received(change), SIGNED_AT)).toEqual(
      refused("mismatch"),
    );
  });

  test.each([
    { what: "301 seconds after it was signed", now: SIGNED_AT + seconds(301) },
    { what: "301 seconds before it was signed", now: SIGNED_AT - seconds(301) },
    { what: "a millisecond past 300 seconds after", now: SIGNED_AT + seconds(300) + 1 },
    { what: "a millisecond past 300 seconds before", now: SIGNED_AT - seconds(300) - 1 },
    { what: "a day after it was signed", now: SIGNED_AT + seconds(86_400) },
    // A clock reading that is not a number is no time at all. Every comparison with it is false, so a
    // check written as "too far off" would pass it, and the window would be off.
    { what: "with a clock that reads NaN", now: NaN },
    { what: "with a clock that reads nothing", now: undefined as unknown as number },
  ])("a good signature read $what: stale", async ({ now }) => {
    expect(await verify(SECRET, received(), now)).toEqual(refused("stale"));
  });

  test.each<Row>([
    { what: "no timestamp", change: { timestamp: null } },
    { what: "no signature", change: { signature: null } },
    { what: "neither header", change: { timestamp: null, signature: null } },
  ])("$what: missing", async ({ change }) => {
    expect(await verify(SECRET, received(change), SIGNED_AT)).toEqual(refused("missing"));
  });

  test.each<Row>([
    { what: 'the signature "v1=xyz"', change: { signature: "v1=xyz" } },
    { what: "a version other than v1", change: { signature: `v2=${HEX}` } },
    { what: "uppercase hex", change: { signature: `v1=${HEX.toUpperCase()}` } },
    { what: "64 characters that are not hex", change: { signature: `v1=${"g".repeat(64)}` } },
    { what: "no v1= in front", change: { signature: HEX } },
    { what: "63 hex digits", change: { signature: `v1=${HEX.slice(1)}` } },
    { what: "65 hex digits", change: { signature: `v1=${HEX}0` } },
    { what: "an empty signature", change: { signature: "" } },
    { what: "a space before the signature", change: { signature: ` ${POST_VECTOR.signature}` } },
    { what: "a newline after the signature", change: { signature: `${POST_VECTOR.signature}\n` } },
    { what: 'the timestamp "12a"', change: { timestamp: "12a" } },
    { what: "an empty timestamp", change: { timestamp: "" } },
    { what: "a negative timestamp", change: { timestamp: `-${POST_VECTOR.timestamp}` } },
    {
      what: "a timestamp with a decimal point",
      change: { timestamp: `${POST_VECTOR.timestamp}.0` },
    },
    { what: "a space before the timestamp", change: { timestamp: ` ${POST_VECTOR.timestamp}` } },
    // The signed text is built from the number, so it has to be written the way sign writes it.
    { what: "a timestamp with a leading zero", change: { timestamp: `0${POST_VECTOR.timestamp}` } },
  ])("$what: malformed", async ({ change }) => {
    expect(await verify(SECRET, received(change), SIGNED_AT)).toEqual(refused("malformed"));
  });

  test.each([
    { what: "no secret", secret: undefined },
    { what: "an empty secret", secret: "" },
    { what: "a secret of 63 characters", secret: SECRET.slice(1) },
  ])("$what: not_configured", async ({ secret }) => {
    // For a request that is right in every other way, and for one with no headers at all: this
    // is decided before the request is looked at.
    expect(await verify(secret, received(), SIGNED_AT)).toEqual(refused("not_configured"));
    expect(
      await verify(secret, received({ timestamp: null, signature: null }), SIGNED_AT),
    ).toEqual(refused("not_configured"));
  });

  test("a short secret is refused even for a request that was signed with it", async () => {
    const short = SECRET.slice(1);
    const request = { method: "POST", path: "/automation/results", body: "{}" };
    const headers = await signedHeaders(short, request, SIGNED_AT);
    const result = await verify(
      short,
      { ...request, timestamp: headers[TIMESTAMP_HEADER], signature: headers[SIGNATURE_HEADER] },
      SIGNED_AT,
    );
    expect(result).toEqual(refused("not_configured"));
  });

  // Each row has two problems at once. The one that comes first in this order is the one
  // reported: not_configured, missing, malformed, stale, mismatch.
  const muchLater = SIGNED_AT + seconds(10_000);
  test.each<{
    what: string;
    secret: string | undefined;
    change: Partial<Received>;
    now: number;
    reason: string;
  }>([
    {
      what: "no secret and no headers",
      secret: undefined,
      change: { timestamp: null, signature: null },
      now: SIGNED_AT,
      reason: "not_configured",
    },
    {
      what: "no timestamp and a bad signature",
      secret: SECRET,
      change: { timestamp: null, signature: "v1=xyz" },
      now: SIGNED_AT,
      reason: "missing",
    },
    {
      what: "a bad timestamp and no signature",
      secret: SECRET,
      change: { timestamp: "12a", signature: null },
      now: SIGNED_AT,
      reason: "missing",
    },
    {
      what: "a bad signature, read far too late",
      secret: SECRET,
      change: { signature: "v1=xyz" },
      now: muchLater,
      reason: "malformed",
    },
    {
      what: "a bad timestamp, read far too late",
      secret: SECRET,
      change: { timestamp: "12a" },
      now: muchLater,
      reason: "malformed",
    },
    {
      what: "a wrong signature, read far too late",
      secret: SECRET,
      change: { body: "changed" },
      now: muchLater,
      reason: "stale",
    },
  ])("$what: $reason comes first", async ({ secret, change, now, reason }) => {
    expect(await verify(secret, received(change), now)).toEqual(refused(reason));
  });
});

test("signedHeaders stamps whole seconds and matches the shared vectors", async () => {
  for (const c of vectors.cases) {
    // A clock reading nearly a second into the vector's second still stamps that second.
    const headers = await signedHeaders(
      SECRET,
      { method: c.method, path: c.path, body: c.body },
      seconds(c.timestamp) + 999,
    );
    expect(headers, `${c.method} ${c.path}`).toEqual({
      "x-lendloop-timestamp": String(c.timestamp),
      "x-lendloop-signature": c.signature,
    });
  }
});

test("signedHeaders round-trips through verify", async () => {
  const now = Date.UTC(2026, 11, 10, 9, 30, 15, 750);
  const request = {
    method: "POST",
    path: "/webhook/lendloop-loan-event?retry=1",
    body: '{"toolName":"Café drill ü"}',
  };

  const headers = await signedHeaders(SECRET, request, now);

  const result = await verify(
    SECRET,
    { ...request, timestamp: headers[TIMESTAMP_HEADER], signature: headers[SIGNATURE_HEADER] },
    now,
  );
  expect(result).toEqual({ ok: true });
});
