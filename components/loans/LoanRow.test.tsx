import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import type { LoanView } from "@/convex/loans";
import type { LoanStatus } from "@/convex/lib/constants";
import { aLoan } from "./loan.fixtures";
import { LoanRow } from "./LoanRow";
import { LoanStatusBadge } from "./LoanStatusBadge";

vi.mock("convex/react", () => ({ useMutation: () => vi.fn() }));

const OWNER = { isOwner: true, isBorrower: false } as const;

const row = (changes: Partial<LoanView> = {}) =>
  renderToStaticMarkup(<LoanRow loan={aLoan(changes)} />);

// The words a person reads in the markup.
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

describe("LoanRow", () => {
  test("shows the tool, the days, the other person and where it stands", () => {
    const text = textOf(row());
    expect(text).toContain("Cordless drill");
    expect(text).toContain("21 Dec 2026 to 24 Dec 2026");
    expect(text).toContain("Lender Ada");
    expect(text).toContain("Requested");
  });

  test("writes a one-day loan as a single day", () => {
    const text = textOf(row({ endDate: "2026-12-21" }));
    expect(text).toContain("21 Dec 2026");
    expect(text).not.toContain(" to ");
  });

  test("is a link to the loan's page", () => {
    expect(row()).toContain('href="/loans/j57abc"');
  });

  // Other people appear by first name only, and only the other person: a borrower reads the
  // lender's name and a lender reads the borrower's.
  test("names the lender to a borrower, and the borrower to a lender", () => {
    const asBorrower = textOf(row());
    expect(asBorrower).toContain("Lender Ada");
    expect(asBorrower).not.toContain("Bob");

    const asOwner = textOf(row(OWNER));
    expect(asOwner).toContain("Borrower Bob");
    expect(asOwner).not.toContain("Ada");
  });

  test("says Overdue only for a loan that is", () => {
    expect(textOf(row({ status: "approved" }))).not.toContain("Overdue");
    const text = textOf(row({ status: "approved", overdue: true }));
    expect(text).toContain("Approved");
    expect(text).toContain("Overdue");
  });

  // Review Focus 4: the loan stays in the history after its listing comes down. It keeps the
  // tool's name and says the listing is gone.
  test("marks a loan on a listing that was taken down, and keeps its name", () => {
    const text = textOf(row({ toolRemoved: true }));
    expect(text).toContain("Cordless drill");
    expect(text).toContain("Removed listing");
    expect(textOf(row())).not.toContain("Removed listing");
  });

  test("shows the buttons its viewer may press, and none otherwise", () => {
    const waiting = textOf(row(OWNER));
    expect(waiting).toContain("Approve");
    expect(waiting).toContain("Decline");
    expect(row({ status: "returned", ...OWNER })).not.toContain("<button");
    // Out already: the borrower has nothing to press, and the owner has Mark returned.
    expect(row({ status: "approved", started: true })).not.toContain("<button");
    expect(textOf(row({ status: "approved", started: true, ...OWNER }))).toContain(
      "Mark returned",
    );
  });

  // Until its first day an approved loan is a booking that either side can still end.
  test("shows each side the way out of a booking that has not started", () => {
    expect(textOf(row({ status: "approved" }))).toContain("Cancel booking");
    const owner = textOf(row({ status: "approved", ...OWNER }));
    expect(owner).toContain("Call off");
    expect(owner).not.toContain("Mark returned");
  });

  // A 60-character name with no spaces is clipped unless the title may break anywhere.
  test("lets a long unbroken name wrap inside the card", () => {
    const html = row({ toolName: "x".repeat(60) });
    expect(html).toContain("x".repeat(60));
    expect(html).toContain("wrap-anywhere");
  });

  test("shows a name as text, never as markup", () => {
    const html = row({ toolName: "<img src=x onerror=alert(1)>" });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("LoanStatusBadge", () => {
  const badge = (status: LoanStatus, overdue?: boolean) =>
    renderToStaticMarkup(<LoanStatusBadge status={status} overdue={overdue} />);

  test.each([
    ["requested", "Requested"],
    ["approved", "Approved"],
    ["declined", "Declined"],
    ["cancelled", "Cancelled"],
    ["returned", "Returned"],
  ] as const)("a %s loan reads %s", (status, words) => {
    expect(textOf(badge(status))).toBe(words);
  });

  test("adds Overdue beside the status only when asked", () => {
    expect(textOf(badge("approved", true))).toBe("Approved Overdue");
    expect(textOf(badge("approved", false))).toBe("Approved");
    expect(textOf(badge("approved"))).toBe("Approved");
  });

  test("an overdue loan is the one that looks like a warning", () => {
    expect(badge("approved", true)).toContain('data-variant="destructive"');
    expect(badge("approved")).not.toContain('data-variant="destructive"');
  });
});
