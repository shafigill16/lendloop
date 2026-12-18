// What the accept page (app/reviewer/accept/page.tsx) does with the sign-in token that the private
// reviewer link hands it, with everything outside it passed in, so the steps can be tested in node
// without Clerk, Convex or a browser. It imports nothing, so it is safe to load in the browser.
//
// The steps, in order: sign out whoever is signed in on this browser; sign in with the ticket; check
// that Clerk calls the sign-in complete; make the session the active one; wait for Convex to say the
// visitor is signed in; record the use in the audit log; and only then go to the admin area. A
// failure at any step stops there. From the moment the session may exist, a failure signs the visitor
// out again: no entry in the audit log, no session.

export type AcceptResult = "done" | "failed";

// How long to wait for Convex to say the visitor is signed in once Clerk has made the session. It
// takes a moment; if it has not said so by now it is not going to, and the page says not-found
// rather than leave the visitor looking at a loading screen.
export const CONVEX_WAIT_MS = 15_000;

// Where the visitor goes once the use is recorded.
export const ADMIN_PATH = "/admin";

// Where a failure stopped, for the one line it leaves in the console.
export type AcceptStage =
  // Ending a session that was already on this browser.
  | "sign-out"
  // Clerk did not take the ticket: a bad, used or timed-out token, or no connection.
  | "ticket"
  // Clerk took it but the sign-in is not complete: a second factor or a client-trust check the demo
  // account should not have. The reason is Clerk's status.
  | "status"
  // Clerk could not make the session the active one.
  | "finalize"
  // Convex did not say the visitor was signed in within CONVEX_WAIT_MS.
  | "convex-auth"
  // The use could not be written to the audit log: for instance the demo account is not an admin
  // yet (the reason is then Convex's FORBIDDEN).
  | "record-use"
  // Going to the admin area failed.
  | "navigate";

// The one line a failure leaves: where it stopped, and a fixed word that says why when there is one.
// Never a message, and never the token: see reasonOf.
export type AcceptReport = { stage: AcceptStage; reason?: string };

// The part of Clerk's sign-in (SignInFutureResource) that is used. `status` is read after the
// ticket call, and Clerk's own object updates it in place.
export type TicketSignIn = {
  ticket(params: { ticket: string }): Promise<{ error: { code?: unknown } | null }>;
  readonly status: string;
  finalize(params: {
    navigate: (args: { decorateUrl: (url: string) => string }) => void | Promise<unknown>;
  }): Promise<{ error: { code?: unknown } | null }>;
};

export type AcceptDeps = {
  // Whether this browser already has a session.
  hasSession(): boolean;
  // Signs out and stays on the page.
  signOut(): Promise<void>;
  // Clerk's sign-in as it is now. Asked for when needed: Clerk can replace it when a session ends.
  signIn(): TicketSignIn;
  // What Convex says about the visitor (see createAuthGate).
  convex: Pick<AuthGate, "arm" | "ready">;
  // Writes the audit entry, as the visitor.
  recordUse(): Promise<unknown>;
  // The app's router, for a path inside the app.
  router: { replace(path: string): void };
  // The browser's location, for a whole address, which needs a page load.
  location: { replace(url: string): void };
  log(report: AcceptReport): void;
};

// A reason that is safe to write down: a plain word of at most 64 letters, digits and underscores.
// That fits Clerk's error codes ("session_exists"), its sign-in statuses ("needs_client_trust") and
// the codes Convex refuses with ("FORBIDDEN"), and nothing else: a message, a token or an address
// has spaces, dots, hyphens or slashes in it, or is longer.
const PLAIN_WORD = /^[A-Za-z0-9_]{1,64}$/;

const plainWord = (value: unknown): string | undefined =>
  typeof value === "string" && PLAIN_WORD.test(value) ? value : undefined;

// The reason to log for whatever went wrong: a word given as it is (a sign-in status); else the
// `code` of an error (Clerk's); else the `code` inside a ConvexError's `data`. Never a message.
function reasonOf(failure: unknown): string | undefined {
  if (typeof failure === "string") return plainWord(failure);
  if (typeof failure !== "object" || failure === null) return undefined;
  const { code, data } = failure as { code?: unknown; data?: unknown };
  const fromError = plainWord(code);
  if (fromError !== undefined) return fromError;
  if (typeof data === "object" && data !== null) {
    return plainWord((data as { code?: unknown }).code);
  }
  return undefined;
}

// Runs the steps once for one token. Resolves "done" when the visitor has been sent on to the
// admin area, "failed" when the page should show not-found. It does not throw.
export async function acceptReviewerToken(
  deps: AcceptDeps,
  token: string,
): Promise<AcceptResult> {
  let stage: AcceptStage = "sign-out";
  // True from the moment the session may exist. A failure after that signs it out again.
  let sessionMayExist = false;

  async function fail(failure?: unknown): Promise<"failed"> {
    const reason = reasonOf(failure);
    deps.log(reason === undefined ? { stage } : { stage, reason });
    if (sessionMayExist) {
      try {
        await deps.signOut();
      } catch {
        // Nothing more can be done, and the visitor is told the same either way.
      }
    }
    return "failed";
  }

  try {
    if (deps.hasSession()) await deps.signOut();

    stage = "ticket";
    const signIn = deps.signIn();
    const ticket = await signIn.ticket({ ticket: token });
    if (ticket.error) return await fail(ticket.error);

    // A bad, used or timed-out token comes back as an error above. A sign-in that is not complete
    // is a user who needs more than a ticket (a second factor, a client-trust check).
    stage = "status";
    if (signIn.status !== "complete") return await fail(signIn.status);

    stage = "finalize";
    sessionMayExist = true;
    let decorate = (url: string) => url;
    // Before the session changes, so a "yes" from Convex that belongs to whoever was signed in
    // before is not mistaken for the answer about this one.
    deps.convex.arm();
    const finalized = await signIn.finalize({
      navigate: ({ decorateUrl }) => {
        // Kept for the end: going anywhere comes after the use is recorded, not before.
        decorate = decorateUrl;
      },
    });
    if (finalized.error) return await fail(finalized.error);

    stage = "convex-auth";
    if (!(await deps.convex.ready(CONVEX_WAIT_MS))) return await fail();

    stage = "record-use";
    await deps.recordUse();

    stage = "navigate";
    const to = decorate(ADMIN_PATH);
    // Clerk may give back a whole address (https://...), which needs a page load. That replaces the
    // accept page's entry in the history instead of adding to it.
    if (/^https?:\/\//i.test(to)) deps.location.replace(to);
    else deps.router.replace(to);
    return "done";
  } catch (error) {
    return await fail(error);
  }
}

// The flow, which runs at most once: the ticket works once, and React runs an effect twice in
// development. Every ask gets the first run's answer.
export function createReviewerAccept(deps: AcceptDeps) {
  let started: Promise<AcceptResult> | null = null;
  return {
    run(token: string): Promise<AcceptResult> {
      started ??= acceptReviewerToken(deps, token);
      return started;
    },
  };
}

export type AuthGate = ReturnType<typeof createAuthGate>;

// What the page knows of Convex's answer to "is the visitor signed in?", which it learns from a hook
// as it changes, turned into something a flow can wait on.
//
// When a session is replaced Convex can go on saying yes for the old one for a moment, before it
// says no and then yes for the new one. arm() is called just before the new session is made; a yes
// that was already there then is not taken as the answer until a no has been seen after it.
export function createAuthGate() {
  let authenticated = false;
  let stale = false;
  const waiting = new Set<() => void>();
  const confirmed = () => authenticated && !stale;

  return {
    // Convex's answer now. The page calls this each time it changes.
    set(value: boolean): void {
      authenticated = value;
      if (!value) stale = false;
      if (confirmed()) for (const wake of [...waiting]) wake();
    },
    arm(): void {
      stale = authenticated;
    },
    // Resolves true when Convex says the visitor is signed in, false if it has not within
    // `timeoutMs`.
    ready(timeoutMs: number): Promise<boolean> {
      if (confirmed()) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const finish = (answer: boolean) => {
          clearTimeout(timer);
          waiting.delete(wake);
          resolve(answer);
        };
        const wake = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        waiting.add(wake);
      });
    },
  };
}
