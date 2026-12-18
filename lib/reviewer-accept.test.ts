import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ADMIN_PATH,
  CONVEX_WAIT_MS,
  acceptReviewerToken,
  createAuthGate,
  createReviewerAccept,
  type AcceptDeps,
  type AcceptReport,
  type TicketSignIn,
} from "./reviewer-accept";

// Fake, as everywhere in the tests.
const TOKEN = "t".repeat(48);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// How a stand-in for Clerk's error looks to the flow: a code, and a message that may quote what
// was sent. Only the code may ever reach a log.
const clerkError = (code: string) => ({ code, message: `refused ${TOKEN}` });

type Setup = {
  hasSession?: boolean;
  status?: string;
  ticketError?: { code?: string; message?: string } | null;
  ticketThrows?: unknown;
  finalizeError?: { code?: string; message?: string } | null;
  signOutThrows?: unknown;
  // When Convex says the visitor is signed in, in ms after finalize: "never" leaves it unanswered.
  convexAnswersAfter?: number | "never";
  // What decorateUrl does to the path it is given.
  decorate?: (url: string) => string;
  recordUse?: () => Promise<unknown>;
};

// Every outside thing the flow touches, as stand-ins that write down what was done to them, in
// order, in `calls`.
function harness(setup: Setup = {}) {
  const calls: string[] = [];
  const logs: AcceptReport[] = [];
  const gate = createAuthGate();

  const signIn: TicketSignIn = {
    ticket: vi.fn(async ({ ticket }: { ticket: string }) => {
      calls.push("ticket");
      expect(ticket).toBe(TOKEN);
      if (setup.ticketThrows !== undefined) throw setup.ticketThrows;
      return { error: setup.ticketError ?? null };
    }),
    get status() {
      return setup.status ?? "complete";
    },
    finalize: vi.fn(async ({ navigate }) => {
      calls.push("finalize");
      await navigate({ decorateUrl: setup.decorate ?? ((url) => url) });
      const answersAfter = setup.convexAnswersAfter ?? 0;
      if (answersAfter !== "never") setTimeout(() => gate.set(true), answersAfter);
      return { error: setup.finalizeError ?? null };
    }),
  };

  const deps: AcceptDeps = {
    hasSession: () => setup.hasSession ?? false,
    signOut: vi.fn(async () => {
      calls.push("signOut");
      if (setup.signOutThrows !== undefined) throw setup.signOutThrows;
    }),
    signIn: () => signIn,
    convex: gate,
    recordUse: vi.fn(async () => {
      calls.push("recordUse");
      return await (setup.recordUse ? setup.recordUse() : Promise.resolve(null));
    }),
    router: { replace: vi.fn((path: string) => void calls.push(`router.replace ${path}`)) },
    location: { replace: vi.fn((url: string) => void calls.push(`location.replace ${url}`)) },
    log: vi.fn((report: AcceptReport) => void logs.push(report)),
  };
  return { deps, calls, logs, signIn, gate };
}

// Lets what is waiting on the stand-ins (and on their timers) run to the end.
const settle = () => vi.runAllTimersAsync();

describe("acceptReviewerToken", () => {
  test("signs in with the ticket, records the use, and only then goes to the admin area", async () => {
    const { deps, calls, logs } = harness();

    const done = acceptReviewerToken(deps, TOKEN);
    await settle();

    expect(await done).toBe("done");
    expect(calls).toEqual(["ticket", "finalize", "recordUse", `router.replace ${ADMIN_PATH}`]);
    expect(logs).toEqual([]);
  });

  test("goes nowhere while the use is still being recorded", async () => {
    let finishRecording: () => void = () => {};
    const { deps, calls } = harness({
      recordUse: () => new Promise((resolve) => (finishRecording = () => resolve(null))),
    });

    const done = acceptReviewerToken(deps, TOKEN);
    await settle();
    expect(calls).toEqual(["ticket", "finalize", "recordUse"]);

    finishRecording();
    await settle();
    expect(await done).toBe("done");
    expect(calls).toEqual(["ticket", "finalize", "recordUse", `router.replace ${ADMIN_PATH}`]);
  });

  test("waits for Convex to say the visitor is signed in before it records the use", async () => {
    const { deps, calls } = harness({ convexAnswersAfter: 400 });

    const done = acceptReviewerToken(deps, TOKEN);
    await vi.advanceTimersByTimeAsync(399);
    expect(calls).toEqual(["ticket", "finalize"]);

    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toBe("done");
    expect(calls).toEqual(["ticket", "finalize", "recordUse", `router.replace ${ADMIN_PATH}`]);
  });

  // The visitor who was signed in before may still be the one Convex answers for when the new
  // session is made. The flow arms the gate just before it makes the session, so that earlier yes
  // is not taken for the new visitor's.
  describe("Convex's answer for whoever was signed in before", () => {
    test("is not taken for the new visitor's: with no no in between, the flow waits and gives up", async () => {
      const { deps, calls, gate } = harness({ hasSession: true, convexAnswersAfter: 0 });
      gate.set(true); // the earlier session, which Convex has said yes to

      let result: string | undefined;
      void acceptReviewerToken(deps, TOKEN).then((value) => (result = value));
      await vi.advanceTimersByTimeAsync(CONVEX_WAIT_MS);

      expect(result).toBe("failed");
      expect(calls).not.toContain("recordUse");
    });

    test("is let go of when Convex says no and then yes: the flow goes on", async () => {
      const { deps, calls, gate } = harness({ hasSession: true, convexAnswersAfter: "never" });
      gate.set(true); // the earlier session
      // Convex lets the old session go, and takes the new one, a little after it is made.
      vi.mocked(deps.signIn().finalize).mockImplementation(async ({ navigate }) => {
        await navigate({ decorateUrl: (url) => url });
        setTimeout(() => gate.set(false), 50);
        setTimeout(() => gate.set(true), 100);
        return { error: null };
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await vi.advanceTimersByTimeAsync(100);

      expect(await done).toBe("done");
      expect(calls).toContain("recordUse");
    });
  });

  describe("a session already on this browser", () => {
    test("is signed out first, before the ticket is tried", async () => {
      const { deps, calls } = harness({ hasSession: true });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();

      expect(await done).toBe("done");
      expect(calls).toEqual([
        "signOut",
        "ticket",
        "finalize",
        "recordUse",
        `router.replace ${ADMIN_PATH}`,
      ]);
    });

    test("is not touched when there is none", async () => {
      const { deps } = harness({ hasSession: false });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(deps.signOut).not.toHaveBeenCalled();
    });

    test("that cannot be signed out stops the flow before the ticket is used", async () => {
      const { deps, calls, logs } = harness({
        hasSession: true,
        signOutThrows: Object.assign(new Error("offline"), { code: "network_error" }),
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();

      expect(await done).toBe("failed");
      expect(calls).toEqual(["signOut"]);
      expect(logs).toEqual([{ stage: "sign-out", reason: "network_error" }]);
    });
  });

  describe("a ticket Clerk will not take", () => {
    test("is a failure that goes no further, and says where it stopped and why", async () => {
      const { deps, calls, logs } = harness({
        ticketError: clerkError("sign_in_token_expired"),
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();

      expect(await done).toBe("failed");
      expect(calls).toEqual(["ticket"]);
      expect(logs).toEqual([{ stage: "ticket", reason: "sign_in_token_expired" }]);
      expect(deps.recordUse).not.toHaveBeenCalled();
      expect(deps.router.replace).not.toHaveBeenCalled();
      expect(deps.location.replace).not.toHaveBeenCalled();
    });

    test("is not followed by a sign-out, since no session was made", async () => {
      const { deps } = harness({ ticketError: clerkError("sign_in_token_used") });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(deps.signOut).not.toHaveBeenCalled();
    });

    test("that makes the call throw is a failure at the same step", async () => {
      const { deps, calls, logs } = harness({ ticketThrows: new Error("offline") });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();

      expect(await done).toBe("failed");
      expect(calls).toEqual(["ticket"]);
      expect(logs).toEqual([{ stage: "ticket" }]);
    });
  });

  describe("a sign-in that Clerk does not call complete", () => {
    test.each(["needs_client_trust", "needs_second_factor", "needs_first_factor", "needs_new_password"])(
      "(%s) is a failure at the status check, with the status in the log, and the session is never made",
      async (status) => {
        const { deps, calls, logs } = harness({ status });

        const done = acceptReviewerToken(deps, TOKEN);
        await settle();

        expect(await done).toBe("failed");
        expect(calls).toEqual(["ticket"]);
        expect(logs).toEqual([{ stage: "status", reason: status }]);
        expect(deps.recordUse).not.toHaveBeenCalled();
      },
    );
  });

  describe("a session Clerk cannot make active", () => {
    test("is a failure, which signs out again in case anything was made", async () => {
      const { deps, calls, logs } = harness({
        finalizeError: clerkError("session_not_found"),
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();

      expect(await done).toBe("failed");
      expect(calls).toEqual(["ticket", "finalize", "signOut"]);
      expect(logs).toEqual([{ stage: "finalize", reason: "session_not_found" }]);
      expect(deps.recordUse).not.toHaveBeenCalled();
    });
  });

  describe("Convex not saying the visitor is signed in", () => {
    test("is a failure after 15 seconds, which signs out again and records nothing", async () => {
      const { deps, calls, logs } = harness({ convexAnswersAfter: "never" });
      expect(CONVEX_WAIT_MS).toBe(15_000);

      let result: string | undefined;
      void acceptReviewerToken(deps, TOKEN).then((value) => (result = value));
      await vi.advanceTimersByTimeAsync(CONVEX_WAIT_MS - 1);
      expect(result).toBeUndefined();
      expect(calls).toEqual(["ticket", "finalize"]);

      await vi.advanceTimersByTimeAsync(1);
      expect(result).toBe("failed");
      expect(calls).toEqual(["ticket", "finalize", "signOut"]);
      expect(logs).toEqual([{ stage: "convex-auth" }]);
      expect(deps.recordUse).not.toHaveBeenCalled();
      expect(deps.router.replace).not.toHaveBeenCalled();
    });

    test("leaves no timer running once it has answered", async () => {
      const { deps } = harness({ convexAnswersAfter: 100 });

      const done = acceptReviewerToken(deps, TOKEN);
      await vi.advanceTimersByTimeAsync(100);
      await done;

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("a use that cannot be recorded", () => {
    test("signs the visitor out again, shows not-found, and never goes to the admin area", async () => {
      const { deps, calls, logs } = harness({
        recordUse: () =>
          Promise.reject(
            Object.assign(new Error("[Request ID: 1a2b] Server Error"), {
              data: { code: "FORBIDDEN", message: "Only an admin can do this." },
            }),
          ),
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();

      expect(await done).toBe("failed");
      expect(calls).toEqual(["ticket", "finalize", "recordUse", "signOut"]);
      expect(logs).toEqual([{ stage: "record-use", reason: "FORBIDDEN" }]);
      expect(deps.router.replace).not.toHaveBeenCalled();
      expect(deps.location.replace).not.toHaveBeenCalled();
    });

    test("for a reason with no code logs the step and nothing else", async () => {
      const { deps, logs } = harness({
        recordUse: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:3210")),
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(logs).toEqual([{ stage: "record-use" }]);
    });

    test("still ends as a failure when the sign-out that follows it fails too", async () => {
      const { deps, logs } = harness({
        recordUse: () => Promise.reject(new Error("down")),
      });
      vi.mocked(deps.signOut).mockRejectedValue(new Error("also down"));

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();

      expect(await done).toBe("failed");
      expect(logs).toHaveLength(1);
    });
  });

  describe("where the visitor is sent", () => {
    test("is the admin path, written through Clerk's decorateUrl", async () => {
      const decorate = vi.fn((url: string) => `${url}?decorated=1`);
      const { deps, calls } = harness({ decorate });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(decorate).toHaveBeenCalledExactlyOnceWith(ADMIN_PATH);
      expect(calls.at(-1)).toBe(`router.replace ${ADMIN_PATH}?decorated=1`);
    });

    test("is a page load that replaces the accept entry when Clerk gives back a whole address", async () => {
      const whole = "https://clerk.example.test/v1/client/handshake?redirect_url=%2Fadmin";
      const { deps, calls } = harness({ decorate: () => whole });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(calls.at(-1)).toBe(`location.replace ${whole}`);
      expect(deps.router.replace).not.toHaveBeenCalled();
    });

    test("is the admin path itself when Clerk never calls the navigate callback", async () => {
      const { deps, calls, gate } = harness();
      deps.signIn = () => ({
        ticket: async () => ({ error: null }),
        status: "complete",
        finalize: async () => {
          setTimeout(() => gate.set(true), 0);
          return { error: null };
        },
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(calls).toEqual(["recordUse", `router.replace ${ADMIN_PATH}`]);
    });
  });

  // Only Clerk's ticket call may be given the token. Nothing it gets back, and nothing the flow
  // hands on or writes, may hold it.
  describe("the token", () => {
    test("is given to the ticket call and to nothing else", async () => {
      const { deps, logs } = harness({
        ticketError: clerkError("sign_in_token_expired"),
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      const everythingElse = JSON.stringify([
        logs,
        vi.mocked(deps.signOut).mock.calls,
        vi.mocked(deps.recordUse).mock.calls,
        vi.mocked(deps.router.replace).mock.calls,
        vi.mocked(deps.location.replace).mock.calls,
        vi.mocked(deps.log).mock.calls,
      ]);
      expect(everythingElse).not.toContain(TOKEN);
    });

    test("is not in the log when a failure's message quotes it", async () => {
      const { deps, logs } = harness({
        recordUse: () => Promise.reject(Object.assign(new Error(TOKEN), { code: "bad", data: TOKEN })),
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(JSON.stringify(logs)).not.toContain(TOKEN);
    });
  });

  // The reason in the log is a fixed word: Clerk's error code, a sign-in status, or the code
  // Convex refused with. Anything that is not a plain word, a message for one, is dropped.
  describe("the reason in the log", () => {
    test.each([
      ["a message with spaces", "Bad token, try again"],
      ["something that looks like a token", `${"a".repeat(40)}.${"b".repeat(40)}`],
      ["a long string", "a".repeat(65)],
      ["an empty string", ""],
      ["a number", 404],
      ["an object", { code: "x" }],
    ])("leaves out %s", async (_what, code) => {
      const { deps, logs } = harness({
        ticketError: { code } as unknown as { code: string },
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(logs).toEqual([{ stage: "ticket" }]);
    });

    test("leaves out the message of a ConvexError that has only a message", async () => {
      const { deps, logs } = harness({
        recordUse: () =>
          Promise.reject(Object.assign(new Error("x"), { data: "Please sign in to continue." })),
      });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(logs).toEqual([{ stage: "record-use" }]);
    });

    test("keeps a code of 64 plain characters and no more", async () => {
      const code = "a".repeat(64);
      const { deps, logs } = harness({ ticketError: { code } });

      const done = acceptReviewerToken(deps, TOKEN);
      await settle();
      await done;

      expect(logs).toEqual([{ stage: "ticket", reason: code }]);
    });
  });

  test("writes one log entry for a failure and none for a success", async () => {
    const failing = harness({ ticketError: clerkError("form_param_nil") });
    const failed = acceptReviewerToken(failing.deps, TOKEN);
    await settle();
    await failed;
    expect(failing.deps.log).toHaveBeenCalledTimes(1);

    const working = harness();
    const worked = acceptReviewerToken(working.deps, TOKEN);
    await settle();
    await worked;
    expect(working.deps.log).not.toHaveBeenCalled();
  });
});

describe("createReviewerAccept", () => {
  // React runs an effect twice in development. The ticket works once, so the second run must not
  // use it again, and must get the first run's answer.
  test("runs the flow once however many times it is asked", async () => {
    const { deps, calls } = harness();
    const accept = createReviewerAccept(deps);

    const first = accept.run(TOKEN);
    const second = accept.run(TOKEN);
    await settle();

    expect(second).toBe(first);
    expect(await first).toBe("done");
    expect(deps.signIn().ticket).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call === "ticket")).toHaveLength(1);
    expect(deps.recordUse).toHaveBeenCalledTimes(1);
  });

  test("does not run it again afterwards either, even with another token", async () => {
    const { deps } = harness();
    const accept = createReviewerAccept(deps);

    const first = accept.run(TOKEN);
    await settle();
    await first;
    const later = await accept.run("u".repeat(48));

    expect(later).toBe("done");
    expect(deps.signIn().ticket).toHaveBeenCalledTimes(1);
    expect(deps.recordUse).toHaveBeenCalledTimes(1);
  });

  test("gives a failed run's answer to a second ask, without trying the ticket again", async () => {
    const { deps } = harness({ ticketError: clerkError("sign_in_token_used") });
    const accept = createReviewerAccept(deps);

    const first = accept.run(TOKEN);
    await settle();
    expect(await first).toBe("failed");
    expect(await accept.run(TOKEN)).toBe("failed");

    expect(deps.signIn().ticket).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledTimes(1);
  });
});

// What the page reads Convex's answer through. Convex says "signed in" for whoever is signed in,
// and when a session is replaced it can still say so for the old one for a moment, so a "yes" that
// was already there when the new session was about to be made does not count.
describe("createAuthGate", () => {
  test("is not ready until Convex says the visitor is signed in", async () => {
    const gate = createAuthGate();
    let ready: boolean | undefined;
    void gate.ready(1000).then((value) => (ready = value));

    await vi.advanceTimersByTimeAsync(500);
    expect(ready).toBeUndefined();

    gate.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
  });

  test("is ready at once when it has already been told so", async () => {
    const gate = createAuthGate();
    gate.set(true);

    expect(await gate.ready(1000)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("gives up, saying no, when the time it was given has run out", async () => {
    const gate = createAuthGate();
    let ready: boolean | undefined;
    void gate.ready(1000).then((value) => (ready = value));

    await vi.advanceTimersByTimeAsync(999);
    expect(ready).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("wakes everyone who is waiting", async () => {
    const gate = createAuthGate();
    const answers: boolean[] = [];
    void gate.ready(1000).then((value) => answers.push(value));
    void gate.ready(1000).then((value) => answers.push(value));

    gate.set(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(answers).toEqual([true, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("ignores a yes that was already there when it was armed, until it has seen a no", async () => {
    const gate = createAuthGate();
    gate.set(true); // the visitor who was signed in before
    gate.arm();
    let ready: boolean | undefined;
    void gate.ready(1000).then((value) => (ready = value));

    gate.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBeUndefined();

    gate.set(false); // Convex lets the old session go...
    gate.set(true); // ...and takes the new one.
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
  });

  test("takes the first yes after a no as it comes when it was armed with Convex saying no", async () => {
    const gate = createAuthGate();
    gate.set(false);
    gate.arm();
    let ready: boolean | undefined;
    void gate.ready(1000).then((value) => (ready = value));

    gate.set(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(ready).toBe(true);
  });

  test("does not take a stale yes as the answer even when asked after it was armed", async () => {
    const gate = createAuthGate();
    gate.set(true);
    gate.arm();

    let ready: boolean | undefined;
    void gate.ready(1000).then((value) => (ready = value));
    await vi.advanceTimersByTimeAsync(1000);

    expect(ready).toBe(false);
  });
});
