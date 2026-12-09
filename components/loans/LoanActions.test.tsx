import { ConvexError } from "convex/values";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import { LOAN_STATUSES, type LoanStatus } from "@/convex/lib/constants";
import type { LoanView } from "@/convex/loans";
import { LoanActions, runLoanAction, type LoanAction } from "./LoanActions";
import { aLoan } from "./loan.fixtures";

vi.mock("convex/react", () => ({ useMutation: () => vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const markup = (loan: LoanView) =>
  renderToStaticMarkup(<LoanActions loan={loan} />);

// The words printed on each button, in order, without any icon. A button's accessible name can
// say more (which tool, whose request), so these are checked apart, below.
function labels(html: string): string[] {
  return [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map(
    ([, inner]) => inner.replace(/<[^>]*>/g, "").trim(),
  );
}

function accessibleNames(html: string): string[] {
  return [...html.matchAll(/aria-label="([^"]*)"/g)].map(([, name]) =>
    name.replace(/&#x27;/g, "'"),
  );
}

type Viewer = "borrower" | "owner" | "neither";
const VIEWERS = ["borrower", "owner", "neither"] as const;
const as = (who: Viewer) => ({
  isOwner: who === "owner",
  isBorrower: who === "borrower",
});

// What each person is offered, for every status. Anything not listed here must not be offered:
// the server would refuse it, and a button that always fails is worse than none. Written as a
// Record, so a new status cannot be added without saying what it offers.
const OFFERED: Record<LoanStatus, Record<Viewer, string[]>> = {
  requested: {
    borrower: ["Cancel request"],
    owner: ["Approve", "Decline"],
    neither: [],
  },
  approved: { borrower: [], owner: ["Mark returned"], neither: [] },
  declined: { borrower: [], owner: [], neither: [] },
  cancelled: { borrower: [], owner: [], neither: [] },
  returned: { borrower: [], owner: [], neither: [] },
};

describe.each(LOAN_STATUSES)("LoanActions for a loan that is %s", (status) => {
  test.each(VIEWERS)("offers the %s only what they may do", (who) => {
    const html = markup(aLoan({ status, ...as(who) }));
    expect(labels(html)).toEqual(OFFERED[status][who]);
  });
});

describe("LoanActions", () => {
  test("draws nothing when there is nothing to do", () => {
    expect(markup(aLoan({ status: "returned", ...as("owner") }))).toBe("");
    expect(markup(aLoan({ status: "requested", ...as("neither") }))).toBe("");
  });

  // An overdue loan is still an approved one: the owner can still mark it returned.
  test("lets the owner mark an overdue loan returned", () => {
    const html = markup(aLoan({ status: "approved", overdue: true, ...as("owner") }));
    expect(labels(html)).toEqual(["Mark returned"]);
  });

  test("offers the same on a loan whose listing was taken down", () => {
    const html = markup(
      aLoan({ status: "approved", toolRemoved: true, ...as("owner") }),
    );
    expect(labels(html)).toEqual(["Mark returned"]);
  });

  // Several rows on one page have the same buttons, so each says which one it is for. Each name
  // starts with the words printed on the button.
  test("names the tool, and the person, on each button for a screen reader", () => {
    expect(
      accessibleNames(markup(aLoan({ status: "requested", ...as("owner") }))),
    ).toEqual([
      "Approve Bob's request for Cordless drill",
      "Decline Bob's request for Cordless drill",
    ]);
    expect(
      accessibleNames(markup(aLoan({ status: "requested", ...as("borrower") }))),
    ).toEqual(["Cancel request for Cordless drill"]);
    expect(
      accessibleNames(markup(aLoan({ status: "approved", ...as("owner") }))),
    ).toEqual(["Mark returned: Cordless drill"]);
  });

  test("starts with every button ready to press", () => {
    const html = markup(aLoan({ status: "requested", ...as("owner") }));
    expect(html).not.toContain('disabled=""');
  });

  // The two that cannot be taken back ask first. The question sits in a dialog that is not drawn
  // until it is opened, so what is checked here is that these two are dialog buttons and that
  // Approve is not.
  test("asks before declining or cancelling, and not before approving", () => {
    const owner = markup(aLoan({ status: "requested", ...as("owner") }));
    const [approve, decline] = owner.split("<button").slice(1);
    expect(approve).not.toContain('aria-haspopup="dialog"');
    expect(decline).toContain('aria-haspopup="dialog"');

    const borrower = markup(aLoan({ status: "requested", ...as("borrower") }));
    expect(borrower).toContain('aria-haspopup="dialog"');
  });
});

describe("runLoanAction", () => {
  const loanId = "j57abc" as Id<"loans">;
  // One stand-in for each server function, so a test can see which of them was called.
  const server = () => ({
    approve: vi.fn().mockResolvedValue(null),
    decline: vi.fn().mockResolvedValue(null),
    cancel: vi.fn().mockResolvedValue(null),
    markReturned: vi.fn().mockResolvedValue(null),
  });

  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
  });

  // Approve and Decline take the same arguments, so only this tells a button that calls the
  // wrong one from one that calls the right one.
  test.each([
    ["approve", "Request approved."],
    ["decline", "Request declined."],
    ["cancel", "Request cancelled."],
    ["markReturned", "Marked as returned."],
  ] as const satisfies ReadonlyArray<readonly [LoanAction, string]>)(
    "%s calls its own server function with the loan's id, then says %s",
    async (action, said) => {
      const calls = server();
      await runLoanAction(action, loanId, calls);
      for (const [name, call] of Object.entries(calls)) {
        if (name === action) expect(call).toHaveBeenCalledExactlyOnceWith({ loanId });
        else expect(call).not.toHaveBeenCalled();
      }
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(said);
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  // The check in the brief: a second request for days that are already approved cannot be
  // approved, and the toast says why in the server's words.
  test("shows the server's own message when it refuses", async () => {
    const message =
      "You've already approved a loan of this tool that overlaps these dates.";
    const calls = {
      ...server(),
      approve: vi.fn().mockRejectedValue(new ConvexError({ code: "CONFLICT", message })),
    };
    await runLoanAction("approve", loanId, calls);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(toast.success).not.toHaveBeenCalled();
  });

  test("shows a plain message, never the details, for any other failure", async () => {
    const calls = {
      ...server(),
      approve: vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:3210")),
    };
    await runLoanAction("approve", loanId, calls);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Something went wrong. Please try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  // The buttons wait while the server answers, and come back when this is over.
  test("finishes even when the call fails, so the buttons can come back", async () => {
    const calls = { ...server(), decline: vi.fn().mockRejectedValue(new Error("offline")) };
    await expect(runLoanAction("decline", loanId, calls)).resolves.toBeUndefined();
  });
});
