import { ConvexError } from "convex/values";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import { LOAN_STATUSES, type LoanStatus } from "@/convex/lib/constants";
import type { LoanView } from "@/convex/loans";
import {
  confirmCopy,
  LoanActions,
  runLoanAction,
  useLoanMutations,
  type LoanAction,
} from "./LoanActions";
import { aLoan } from "./loan.fixtures";

// useMutation hands back a stand-in that remembers which server function it was made for, so a
// test can see how each action is wired.
vi.mock("convex/react", async () => {
  const { getFunctionName } = await import("convex/server");
  return {
    useMutation: (ref: Parameters<typeof getFunctionName>[0]) =>
      Object.assign(vi.fn(), { functionName: getFunctionName(ref) }),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const markup = (loan: LoanView) =>
  renderToStaticMarkup(<LoanActions loan={loan} />);

// Each button's opening tag and the words printed on it, in order, without any icon. A button's
// accessible name can say more (which tool, whose request), so that is checked apart, below.
function buttons(html: string): { attributes: string; label: string }[] {
  return [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map(
    ([, attributes, inner]) => ({
      attributes,
      label: inner.replace(/<[^>]*>/g, "").trim(),
    }),
  );
}

const labels = (html: string) => buttons(html).map(({ label }) => label);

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

// Before the loan's first day, and from it. Only an approved loan treats the two differently.
const PHASES = [
  { when: "before its first day", started: false },
  { when: "from its first day", started: true },
] as const;

type Offered = Record<Viewer, string[]>;
const NOTHING: Offered = { borrower: [], owner: [], neither: [] };
const either = (offered: Offered) => ({ before: offered, after: offered });

// What each person is offered, for every status. Anything not listed here must not be offered:
// the server would refuse it, and a button that always fails is worse than none. Written as a
// Record, so a new status cannot be added without saying what it offers.
const OFFERED: Record<LoanStatus, { before: Offered; after: Offered }> = {
  requested: either({
    borrower: ["Cancel request"],
    owner: ["Approve", "Decline"],
    neither: [],
  }),
  // Until its first day an approved loan is a booking, which either side can still end. From
  // then on the tool is out, and only the owner closes the loan, by marking it returned.
  approved: {
    before: { borrower: ["Cancel booking"], owner: ["Call off"], neither: [] },
    after: { borrower: [], owner: ["Mark returned"], neither: [] },
  },
  declined: either(NOTHING),
  cancelled: either(NOTHING),
  returned: either(NOTHING),
};

describe.each(LOAN_STATUSES)("LoanActions for a loan that is %s", (status) => {
  describe.each(PHASES)("$when", ({ started }) => {
    test.each(VIEWERS)("offers the %s only what they may do", (who) => {
      const html = markup(aLoan({ status, started, ...as(who) }));
      expect(labels(html)).toEqual(
        OFFERED[status][started ? "after" : "before"][who],
      );
    });
  });
});

describe("LoanActions", () => {
  test("draws nothing when there is nothing to do", () => {
    expect(markup(aLoan({ status: "returned", ...as("owner") }))).toBe("");
    expect(markup(aLoan({ status: "requested", ...as("neither") }))).toBe("");
    expect(markup(aLoan({ status: "approved", ...as("neither") }))).toBe("");
  });

  // An overdue loan is still an approved one that has started: the owner can still mark it
  // returned.
  test("lets the owner mark an overdue loan returned", () => {
    const html = markup(
      aLoan({ status: "approved", started: true, overdue: true, ...as("owner") }),
    );
    expect(labels(html)).toEqual(["Mark returned"]);
  });

  test("offers the same on a loan whose listing was taken down", () => {
    const out = markup(
      aLoan({ status: "approved", started: true, toolRemoved: true, ...as("owner") }),
    );
    expect(labels(out)).toEqual(["Mark returned"]);
    // A booking on a listing that has come down can still be called off, and cancelled.
    const booked = aLoan({ status: "approved", toolRemoved: true });
    expect(labels(markup({ ...booked, ...as("owner") }))).toEqual(["Call off"]);
    expect(labels(markup({ ...booked, ...as("borrower") }))).toEqual([
      "Cancel booking",
    ]);
  });

  // Several rows on one page have the same buttons, so each says which one it is for. Each name
  // starts with the words printed on the button.
  test("names the tool, and the person, on each button for a screen reader", () => {
    const names = (changes: Partial<LoanView>) =>
      accessibleNames(markup(aLoan(changes)));
    expect(names({ status: "requested", ...as("owner") })).toEqual([
      "Approve Bob's request for Cordless drill",
      "Decline Bob's request for Cordless drill",
    ]);
    expect(names({ status: "requested", ...as("borrower") })).toEqual([
      "Cancel request for Cordless drill",
    ]);
    expect(names({ status: "approved", ...as("borrower") })).toEqual([
      "Cancel booking for Cordless drill",
    ]);
    expect(names({ status: "approved", ...as("owner") })).toEqual([
      "Call off Bob's booking for Cordless drill",
    ]);
    expect(names({ status: "approved", started: true, ...as("owner") })).toEqual([
      "Mark returned: Cordless drill",
    ]);
  });

  test("starts every accessible name with the words printed on the button", () => {
    let seen = 0;
    for (const status of LOAN_STATUSES) {
      for (const { started } of PHASES) {
        for (const who of VIEWERS) {
          const html = markup(aLoan({ status, started, ...as(who) }));
          const names = accessibleNames(html);
          labels(html).forEach((label, i) => {
            expect(names[i].startsWith(label), `${names[i]} / ${label}`).toBe(true);
            seen++;
          });
        }
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  test("starts with every button ready to press", () => {
    const html = markup(aLoan({ status: "requested", ...as("owner") }));
    expect(html).not.toContain('disabled=""');
  });

  // Everything that cannot be taken back asks first: declining, cancelling a request or a booking,
  // calling a booking off, and marking a tool returned (which also sends the borrower a receipt).
  // The question sits in a dialog that is not drawn until it is opened, so what is checked here is
  // that each of these is a dialog button and that Approve is not.
  test("asks before every button except Approve", () => {
    const asked = new Map<string, boolean>();
    for (const status of LOAN_STATUSES) {
      for (const { started } of PHASES) {
        for (const who of VIEWERS) {
          for (const { attributes, label } of buttons(
            markup(aLoan({ status, started, ...as(who) })),
          )) {
            asked.set(label, attributes.includes('aria-haspopup="dialog"'));
          }
        }
      }
    }
    expect(Object.fromEntries(asked)).toEqual({
      Approve: false,
      Decline: true,
      "Cancel request": true,
      "Cancel booking": true,
      "Call off": true,
      "Mark returned": true,
    });
  });
});

// The question each confirmation puts to the person. The dialog itself is not drawn until it is
// opened, so its words are checked here, where they are made.
describe("confirmCopy", () => {
  const loan = aLoan({
    ownerFirstName: "Ada",
    borrowerFirstName: "Bob",
    toolName: "Cordless drill",
    startDate: "2026-12-21",
    endDate: "2026-12-24",
  });
  const DAYS = "21 Dec 2026 to 24 Dec 2026";

  test.each([
    {
      action: "decline",
      title: "Decline this request?",
      confirmLabel: "Decline request",
      says: [`Bob asked to borrow Cordless drill for ${DAYS}`],
    },
    {
      action: "cancel",
      title: "Cancel this request?",
      confirmLabel: "Cancel request",
      says: [`Your request to borrow Cordless drill from Ada for ${DAYS}`],
    },
    {
      action: "cancelBooking",
      title: "Cancel this booking?",
      confirmLabel: "Cancel booking",
      says: [
        `Ada approved your request to borrow Cordless drill for ${DAYS}`,
        "Ada will be told",
      ],
    },
    {
      action: "callOff",
      title: "Call off this booking?",
      confirmLabel: "Call off booking",
      says: [
        `You approved Bob's request to borrow Cordless drill for ${DAYS}`,
        "Bob will be told",
      ],
    },
    {
      action: "markReturned",
      title: "Mark this tool as returned?",
      confirmLabel: "Mark returned",
      says: ["Cordless drill is back", "Bob will be sent a receipt"],
    },
  ] as const)(
    "$action asks $title and says what follows",
    ({ action, title, confirmLabel, says }) => {
      const copy = confirmCopy(action, loan);
      expect(copy.title).toBe(title);
      expect(copy.confirmLabel).toBe(confirmLabel);
      for (const words of says) expect(copy.description).toContain(words);
      // Every one of them is for something that cannot be undone, and says so.
      expect(copy.description).toMatch(/can't be undone/);
      // The way back is plain, and not the same words as the way forward.
      expect(copy.keepLabel).not.toBe(copy.confirmLabel);
    },
  );
});

describe("runLoanAction", () => {
  const loanId = "j57abc" as Id<"loans">;
  // One stand-in for each server function, so a test can see which of them was called.
  const server = () => ({
    approve: vi.fn().mockResolvedValue(null),
    decline: vi.fn().mockResolvedValue(null),
    cancel: vi.fn().mockResolvedValue(null),
    cancelBooking: vi.fn().mockResolvedValue(null),
    callOff: vi.fn().mockResolvedValue(null),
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
    ["cancelBooking", "Booking cancelled."],
    ["callOff", "Booking called off."],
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

  // A second request for days that are already approved cannot be approved, and the toast says
  // why in the server's words.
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

  // The loan can have moved on since the page was drawn: the day it was a booking, and now it has
  // started. The server says so, and the toast repeats it.
  test("shows the server's own words when a booking can no longer be called off", async () => {
    const message =
      "This loan has already started, so it can't be called off. Mark it returned when the tool is back.";
    const calls = {
      ...server(),
      callOff: vi.fn().mockRejectedValue(new ConvexError({ code: "CONFLICT", message })),
    };
    await runLoanAction("callOff", loanId, calls);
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

// The table above only proves that an action reaches the function it is given. Which server
// function that is, for each action, is decided where the table is built.
describe("useLoanMutations", () => {
  test("wires each action to its own server function", () => {
    let wired: ReturnType<typeof useLoanMutations> | undefined;
    function Probe() {
      wired = useLoanMutations();
      return null;
    }
    renderToStaticMarkup(<Probe />);

    expect(wired).toBeDefined();
    expect(
      Object.fromEntries(
        Object.entries(wired ?? {}).map(([action, call]) => [
          action,
          (call as unknown as { functionName: string }).functionName,
        ]),
      ),
    ).toEqual({
      approve: "loans:approve",
      decline: "loans:decline",
      // Cancelling a request and cancelling a booking are the same call: the server tells them
      // apart by where the loan stands.
      cancel: "loans:cancel",
      cancelBooking: "loans:cancel",
      callOff: "loans:callOff",
      markReturned: "loans:markReturned",
    });
  });
});
