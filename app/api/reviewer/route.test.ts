import { format } from "node:util";
import { clerkClient } from "@clerk/nextjs/server";
import { NextRequest } from "next/server";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  type MockInstance,
} from "vitest";
import { GET } from "./route";

// Clerk is never called for real: its client is replaced by one that answers from here.
const clerk = vi.hoisted(() => ({ createSignInToken: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({
  clerkClient: vi.fn(async () => ({
    signInTokens: { createSignInToken: clerk.createSignInToken },
  })),
}));

// Obviously fake values (repeated letters), so nothing here can be taken for a real secret.
const CODE = "c".repeat(40);
const TOKEN = "t".repeat(48);
const USER_ID = "user_demo";
const NOW = new Date("2026-12-20T12:00:00.000Z");
const ENDS = "2026-12-25T00:00:00.000Z";
const MINUTE = 60_000;

// What every refusal looks like: no body, and the one header that keeps it out of every cache.
const REFUSAL_HEADERS = { "cache-control": "no-store" };

// The limit is per client address and the route remembers addresses between tests, so each test
// that does not care about it uses an address of its own.
let counter = 0;
const freshAddress = () => `203.0.113.${(counter += 1)}`;

function visit(code: string | null, address: string = freshAddress()) {
  const url = new URL("https://lendloop.test/api/reviewer");
  if (code !== null) url.searchParams.set("code", code);
  return GET(new NextRequest(url, { headers: { "x-forwarded-for": address } }));
}

// A visit with the query string written out, for what searchParams.set cannot make: a parameter
// given twice, or a "+" that was never encoded.
function visitWith(query: string, address: string = freshAddress()) {
  const url = new URL(`https://lendloop.test/api/reviewer?${query}`);
  return GET(new NextRequest(url, { headers: { "x-forwarded-for": address } }));
}

const headersOf = (response: Response) => Object.fromEntries(response.headers);

// Everything the route writes to the console is held back and kept, so a test can say what a log
// would have held. `consoleError` and `consoleInfo` are the two the route is expected to use.
let consoleError: MockInstance;
let consoleInfo: MockInstance;
let everyConsoleMethod: MockInstance[];
const logged = () =>
  everyConsoleMethod.flatMap((spy) =>
    spy.mock.calls.map((call: unknown[]) => format(...call)),
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("REVIEWER_LINK_CODE", CODE);
  vi.stubEnv("REVIEWER_LINK_EXPIRES", ENDS);
  vi.stubEnv("REVIEWER_USER_ID", USER_ID);
  clerk.createSignInToken.mockReset();
  clerk.createSignInToken.mockResolvedValue({ token: TOKEN });
  vi.mocked(clerkClient).mockClear();
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {});
  everyConsoleMethod = [
    consoleError,
    consoleInfo,
    vi.spyOn(console, "log").mockImplementation(() => {}),
    vi.spyOn(console, "warn").mockImplementation(() => {}),
    vi.spyOn(console, "debug").mockImplementation(() => {}),
  ];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("a right code", () => {
  test("redirects to the accept page with the token, and says so to no cache and no referrer", async () => {
    const response = await visit(CODE);

    expect(response.status).toBe(307);
    expect(headersOf(response)).toEqual({
      location: `/reviewer/accept?token=${TOKEN}`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    expect(await response.text()).toBe("");
  });

  test("asks Clerk for a token for the demo user that lasts 60 seconds, once", async () => {
    await visit(CODE);

    expect(clerk.createSignInToken).toHaveBeenCalledExactlyOnceWith({
      userId: USER_ID,
      expiresInSeconds: 60,
    });
  });

  test("sends only the token on, written so that nothing in it can end the parameter", async () => {
    clerk.createSignInToken.mockResolvedValue({ token: "x&y#z=1 2" });

    const response = await visit(CODE);

    const location = new URL(response.headers.get("location")!, "https://lendloop.test");
    expect(location.pathname).toBe("/reviewer/accept");
    expect([...location.searchParams.keys()]).toEqual(["token"]);
    expect(location.searchParams.get("token")).toBe("x&y#z=1 2");
    expect(location.hash).toBe("");
  });

  test("never sends the code on", async () => {
    const response = await visit(CODE);
    expect(headersOf(response).location).not.toContain(CODE);
  });

  test("works for a link that ends exactly 90 days from now", async () => {
    vi.stubEnv("REVIEWER_LINK_EXPIRES", "2027-03-20T12:00:00.000Z");

    expect((await visit(CODE)).status).toBe(307);
  });

  test("takes the user from the variable as it was set, without the spaces around it", async () => {
    vi.stubEnv("REVIEWER_USER_ID", ` ${USER_ID}\n`);

    await visit(CODE);

    expect(clerk.createSignInToken).toHaveBeenCalledExactlyOnceWith({
      userId: USER_ID,
      expiresInSeconds: 60,
    });
  });
});

// Whatever is wrong, the visitor sees the same thing: nothing, which is a 404, and cannot tell a
// guess from a link that has been switched off from a link that has ended.
describe("anything else", () => {
  const cases: Array<[string, () => Promise<Response>]> = [
    ["a wrong code", () => visit("w".repeat(40))],
    ["a wrong code of another length", () => visit("w")],
    ["no code", () => visit(null)],
    ["an empty code", () => visit("")],
    [
      "a link with no code set",
      () => {
        vi.stubEnv("REVIEWER_LINK_CODE", "");
        return visit(CODE);
      },
    ],
    [
      "a link with its code unset",
      () => {
        vi.stubEnv("REVIEWER_LINK_CODE", undefined);
        return visit(CODE);
      },
    ],
    [
      "a link with a code of 31 characters",
      () => {
        vi.stubEnv("REVIEWER_LINK_CODE", "c".repeat(31));
        return visit("c".repeat(31));
      },
    ],
    [
      "a link whose code has a plus in it, sent exactly as it is set",
      () => {
        const withPlus = `${"c".repeat(20)}+${"c".repeat(20)}`;
        vi.stubEnv("REVIEWER_LINK_CODE", withPlus);
        return visit(withPlus);
      },
    ],
    [
      "a link with no end date",
      () => {
        vi.stubEnv("REVIEWER_LINK_EXPIRES", undefined);
        return visit(CODE);
      },
    ],
    [
      "a link with an end date that cannot be read",
      () => {
        vi.stubEnv("REVIEWER_LINK_EXPIRES", "next week");
        return visit(CODE);
      },
    ],
    [
      "a link with an end date that is not on the calendar",
      () => {
        vi.stubEnv("REVIEWER_LINK_EXPIRES", "2027-02-30T00:00:00.000Z");
        return visit(CODE);
      },
    ],
    [
      "a link that ends a millisecond over 90 days from now",
      () => {
        // 90 days after the fixed clock of these tests, 2026-12-20T12:00:00Z, is 2027-03-20T12:00:00Z.
        vi.stubEnv("REVIEWER_LINK_EXPIRES", "2027-03-20T12:00:00.001Z");
        return visit(CODE);
      },
    ],
    [
      "a link with no user",
      () => {
        vi.stubEnv("REVIEWER_USER_ID", undefined);
        return visit(CODE);
      },
    ],
    [
      "a link that ends this very moment",
      () => {
        vi.stubEnv("REVIEWER_LINK_EXPIRES", NOW.toISOString());
        return visit(CODE);
      },
    ],
    [
      "a link that ended yesterday",
      () => {
        vi.stubEnv("REVIEWER_LINK_EXPIRES", "2026-12-19T12:00:00.000Z");
        return visit(CODE);
      },
    ],
  ];

  test.each(cases)("%s answers 404, with no body and no-store, and asks Clerk for nothing", async (_what, run) => {
    const response = await run();

    expect(response.status).toBe(404);
    expect(headersOf(response)).toEqual(REFUSAL_HEADERS);
    expect(await response.text()).toBe("");
    expect(response.body).toBeNull();
    expect(clerkClient).not.toHaveBeenCalled();
    expect(clerk.createSignInToken).not.toHaveBeenCalled();
  });

  test("is the same response for every one of them", async () => {
    const seen = new Set<string>();
    for (const [, run] of cases) {
      const response = await run();
      vi.unstubAllEnvs();
      vi.stubEnv("REVIEWER_LINK_CODE", CODE);
      vi.stubEnv("REVIEWER_LINK_EXPIRES", ENDS);
      vi.stubEnv("REVIEWER_USER_ID", USER_ID);
      seen.add(
        JSON.stringify([
          response.status,
          response.statusText,
          [...response.headers],
          await response.text(),
        ]),
      );
    }
    expect(seen.size).toBe(1);
  });
});

// A parameter given twice is read as its first value, the way searchParams.get reads it. That is
// all the route looks at: a second value neither helps a wrong first one nor spoils a right one.
describe("a code given more than once", () => {
  test("is read as the first one: the right code first still works", async () => {
    const response = await visitWith(`code=${CODE}&code=${"w".repeat(40)}`);

    expect(response.status).toBe(307);
  });

  test("is read as the first one: a wrong code first is refused, whatever follows it", async () => {
    const response = await visitWith(`code=${"w".repeat(40)}&code=${CODE}`);

    expect(response.status).toBe(404);
    expect(headersOf(response)).toEqual(REFUSAL_HEADERS);
    expect(clerk.createSignInToken).not.toHaveBeenCalled();
  });
});

// "+" in a web address means a space once it is read back, so a code written with one in it could
// never be sent right except by encoding it, and the link does not accept such a code at all.
describe("a code with a plus", () => {
  test("is refused even when it is encoded the way that makes it match", async () => {
    const withPlus = `${"c".repeat(20)}+${"c".repeat(20)}`;
    vi.stubEnv("REVIEWER_LINK_CODE", withPlus);

    expect((await visitWith(`code=${encodeURIComponent(withPlus)}`)).status).toBe(404);
    expect((await visitWith(`code=${withPlus}`)).status).toBe(404);
  });

  test("is read as a space when it is sent as it is, which is why the link will not take one", async () => {
    // A code of letters only is unaffected by any of this.
    expect((await visitWith(`code=${CODE}`)).status).toBe(307);
    expect((await visitWith(`code=${CODE.slice(0, 20)}+${CODE.slice(21)}`)).status).toBe(404);
  });
});

describe("the variables", () => {
  // What this pins is that they are read per request, so within one deployment a change shows at
  // once. It says nothing about a host: on Vercel a changed variable reaches a new deployment only.
  test("are read when each request comes, so within one deployment clearing the code switches the link off", async () => {
    expect((await visit(CODE)).status).toBe(307);

    vi.stubEnv("REVIEWER_LINK_CODE", "");
    expect((await visit(CODE)).status).toBe(404);

    vi.stubEnv("REVIEWER_LINK_CODE", CODE);
    expect((await visit(CODE)).status).toBe(307);
  });

  test("and so is the clock: the same link works until its end date and not after", async () => {
    vi.stubEnv("REVIEWER_LINK_EXPIRES", "2026-12-20T12:00:01.000Z");

    expect((await visit(CODE)).status).toBe(307);

    vi.setSystemTime(new Date("2026-12-20T12:00:01.000Z"));
    expect((await visit(CODE)).status).toBe(404);
  });

  test("within one deployment a new code takes the place of the old one on the next request", async () => {
    vi.stubEnv("REVIEWER_LINK_CODE", "n".repeat(40));

    expect((await visit(CODE)).status).toBe(404);
    expect((await visit("n".repeat(40))).status).toBe(307);
  });
});

describe("when Clerk cannot make the token", () => {
  test("answers the same 404, and writes one fixed line that holds neither the code nor the token", async () => {
    // The kind of error an API client throws: it can quote what it was sent.
    const failure = Object.assign(
      new Error(`Could not sign in ${USER_ID} with ${CODE} and ${TOKEN}`),
      { status: 422, errors: [{ longMessage: `${CODE} ${TOKEN}` }] },
    );
    clerk.createSignInToken.mockRejectedValue(failure);

    const response = await visit(CODE);

    expect(response.status).toBe(404);
    expect(headersOf(response)).toEqual(REFUSAL_HEADERS);
    expect(await response.text()).toBe("");
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(
      "reviewer link: the visitor could not be signed in",
      { status: 422 },
    );
  });

  test("does the same when Clerk's client cannot be made at all", async () => {
    vi.mocked(clerkClient).mockRejectedValueOnce(new Error(`no key for ${CODE}`));

    const response = await visit(CODE);

    expect(response.status).toBe(404);
    expect(headersOf(response)).toEqual(REFUSAL_HEADERS);
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(
      "reviewer link: the visitor could not be signed in",
      { status: undefined },
    );
  });

  test("does the same when Clerk answers with no token, and sends the visitor nowhere", async () => {
    clerk.createSignInToken.mockResolvedValue({});

    const response = await visit(CODE);

    expect(response.status).toBe(404);
    expect(headersOf(response)).toEqual(REFUSAL_HEADERS);
    expect(response.headers.get("location")).toBeNull();
  });

  test("does not log a status that is not a number", async () => {
    clerk.createSignInToken.mockRejectedValue(
      Object.assign(new Error("x"), { status: `${CODE}` }),
    );

    await visit(CODE);

    expect(consoleError).toHaveBeenCalledExactlyOnceWith(
      "reviewer link: the visitor could not be signed in",
      { status: undefined },
    );
  });
});

describe("the console", () => {
  test("never holds the code or the token, whichever way a request goes", async () => {
    clerk.createSignInToken.mockResolvedValueOnce({ token: TOKEN });
    await visit(CODE); // ok
    await visit("w".repeat(40)); // wrong
    await visit(null); // no code
    vi.stubEnv("REVIEWER_LINK_EXPIRES", "2026-12-01T00:00:00.000Z");
    await visit(CODE); // ended
    vi.stubEnv("REVIEWER_LINK_CODE", "");
    await visit(CODE); // off
    vi.stubEnv("REVIEWER_LINK_CODE", CODE);
    vi.stubEnv("REVIEWER_LINK_EXPIRES", ENDS);
    clerk.createSignInToken.mockRejectedValueOnce(
      new Error(`${CODE} ${TOKEN}`),
    );
    await visit(CODE); // Clerk fails
    const address = freshAddress();
    for (let i = 0; i < 11; i += 1) await visit(CODE, address); // over the limit

    const everything = logged().join("\n");
    expect(everything).not.toContain(CODE);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain("w".repeat(40));
    expect(everything).not.toContain("/api/reviewer");
    // Nor who asked, nor which account it signs in as.
    expect(everything).not.toContain("203.0.113.");
    expect(everything).not.toContain(USER_ID);
  });
});

// What the server keeps of a use of the link itself, apart from the audit row that the accept page
// writes from the browser: one fixed line each time a token is issued, so a token that is redeemed
// without the page ever running still leaves a trace in the logs of the host. It holds nothing
// about the request.
const ISSUED_LINE = "reviewer link: a sign-in token was issued";

describe("the line it writes when it issues a token", () => {
  test("is one fixed line, as the only argument and the only output", async () => {
    await visit(CODE);

    expect(consoleInfo).toHaveBeenCalledExactlyOnceWith(ISSUED_LINE);
    expect(logged()).toEqual([ISSUED_LINE]);
  });

  test("is written once for each token issued: ten issued, ten lines, and the refused eleventh adds none", async () => {
    const address = freshAddress();
    for (let i = 0; i < 11; i += 1) await visit(CODE, address);

    expect(clerk.createSignInToken).toHaveBeenCalledTimes(10);
    expect(logged()).toEqual(Array<string>(10).fill(ISSUED_LINE));
  });

  test("is the same line whoever asks, whatever the account and whatever the token", async () => {
    vi.stubEnv("REVIEWER_USER_ID", "user_other");
    clerk.createSignInToken.mockResolvedValue({ token: "q".repeat(60) });

    await visit(CODE, "198.51.100.77");

    expect(logged()).toEqual([ISSUED_LINE]);
    const line = logged().join("\n");
    for (const left of [CODE, "q".repeat(60), "user_other", "198.51.100.77", "/api/reviewer"]) {
      expect(line).not.toContain(left);
    }
  });

  test("is not written for a refusal of any kind", async () => {
    await visit("w".repeat(40)); // wrong
    await visit(null); // no code
    await visit(""); // empty code
    vi.stubEnv("REVIEWER_LINK_EXPIRES", "2026-12-19T12:00:00.000Z");
    await visit(CODE); // ended
    vi.stubEnv("REVIEWER_LINK_EXPIRES", ENDS);
    vi.stubEnv("REVIEWER_LINK_CODE", "c".repeat(31));
    await visit("c".repeat(31)); // code too short, so off
    vi.stubEnv("REVIEWER_LINK_CODE", CODE);
    const address = freshAddress();
    for (let i = 0; i < 10; i += 1) await visit("w".repeat(40), address);
    await visit(CODE, address); // over the limit

    expect(logged()).toEqual([]);
    expect(clerk.createSignInToken).not.toHaveBeenCalled();
  });

  test("is not written when Clerk cannot make the token: the failure line is all there is", async () => {
    clerk.createSignInToken.mockRejectedValue(new Error("down"));

    await visit(CODE);

    expect(consoleInfo).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  test("is not written when Clerk answers with no token", async () => {
    clerk.createSignInToken.mockResolvedValue({});

    await visit(CODE);

    expect(consoleInfo).not.toHaveBeenCalled();
  });
});

describe("the limit of 10 requests a minute from one address", () => {
  test("answers 404 to the 11th, the same 404 as any other refusal", async () => {
    const address = freshAddress();

    for (let i = 1; i <= 10; i += 1) {
      expect((await visit(CODE, address)).status).toBe(307);
    }
    const eleventh = await visit(CODE, address);

    expect(eleventh.status).toBe(404);
    expect(headersOf(eleventh)).toEqual(REFUSAL_HEADERS);
    expect(await eleventh.text()).toBe("");
    // Nothing was asked of Clerk for it.
    expect(clerk.createSignInToken).toHaveBeenCalledTimes(10);
  });

  test("counts a wrong code as a request, so guessing stops after 10 and the right code then is refused too", async () => {
    const address = freshAddress();
    for (let i = 0; i < 10; i += 1) {
      expect((await visit("w".repeat(40), address)).status).toBe(404);
    }

    const response = await visit(CODE, address);

    expect(response.status).toBe(404);
    expect(clerk.createSignInToken).not.toHaveBeenCalled();
  });

  test("does not hold back another address", async () => {
    const address = freshAddress();
    for (let i = 0; i < 11; i += 1) await visit(CODE, address);

    expect((await visit(CODE, freshAddress())).status).toBe(307);
  });

  test("goes by the first address x-forwarded-for gives, not the proxies after it", async () => {
    const address = freshAddress();
    for (let i = 0; i < 10; i += 1) {
      await visit(CODE, `${address}, 10.0.0.${i}`);
    }

    expect((await visit(CODE, `${address}, 10.0.0.99`)).status).toBe(404);
  });

  test("lets the address in again a minute after its first request", async () => {
    const address = freshAddress();
    for (let i = 0; i < 10; i += 1) await visit(CODE, address);
    expect((await visit(CODE, address)).status).toBe(404);

    vi.setSystemTime(new Date(NOW.getTime() + MINUTE - 1));
    expect((await visit(CODE, address)).status).toBe(404);

    vi.setSystemTime(new Date(NOW.getTime() + MINUTE));
    expect((await visit(CODE, address)).status).toBe(307);
  });
});
