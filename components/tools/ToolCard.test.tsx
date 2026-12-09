import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import type { ToolSummary } from "@/convex/tools";
import { AvailabilityBadge } from "./AvailabilityBadge";
import { ToolCard } from "./ToolCard";

const drill: ToolSummary = {
  _id: "k17abc" as Id<"tools">,
  name: "Cordless drill",
  category: "power-tools",
  condition: "good",
  description: "18V, two batteries.",
  ownerFirstName: "Ada",
  ownerTrusted: false,
  availability: { kind: "available" },
  isMine: false,
};

const card = (changes: Partial<ToolSummary> = {}) =>
  renderToStaticMarkup(<ToolCard tool={{ ...drill, ...changes }} />);

describe("ToolCard", () => {
  test("shows what the tool is and who lends it", () => {
    const html = card();
    for (const text of [
      "Cordless drill",
      "Power tools",
      "Good",
      "18V, two batteries.",
      "Ada",
      "Available",
    ]) {
      expect(html).toContain(text);
    }
  });

  test("is a link to the tool's page", () => {
    expect(card()).toContain('href="/tools/k17abc"');
  });

  test("shows the Trusted Lender badge only for a trusted lender", () => {
    expect(card()).not.toContain("Trusted Lender");
    expect(card({ ownerTrusted: true })).toContain("Trusted Lender");
  });

  test("marks the person's own tools as Yours, and no one else's", () => {
    expect(card()).not.toContain("Yours");
    expect(card({ isMine: true })).toContain("Yours");
  });

  test("says when the tool is out, overdue, or booked", () => {
    expect(
      card({ availability: { kind: "on_loan", until: "2026-12-12", overdue: false } }),
    ).toContain("On loan until 12 Dec");
    expect(
      card({ availability: { kind: "on_loan", until: "2026-12-05", overdue: true } }),
    ).toContain("Overdue since 5 Dec");
    expect(
      card({ availability: { kind: "booked", from: "2026-12-12" } }),
    ).toContain("Booked from 12 Dec");
  });

  // A 60-character name with no spaces is clipped unless the title may break anywhere.
  test("lets a long unbroken name wrap inside the card", () => {
    const html = card({ name: "x".repeat(60) });
    expect(html).toContain("x".repeat(60));
    expect(html).toContain("wrap-anywhere");
  });

  test("leaves out the description paragraph when there is none", () => {
    expect(card({ description: "" })).not.toContain("line-clamp-3");
  });

  test("shows a name as text, never as markup", () => {
    const html = card({ name: "<img src=x onerror=alert(1)>" });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("AvailabilityBadge", () => {
  test("uses the same words as the label helper", () => {
    expect(
      renderToStaticMarkup(
        <AvailabilityBadge availability={{ kind: "available" }} />,
      ),
    ).toContain("Available");
  });

  test("an overdue loan is the one that looks like a warning", () => {
    const overdue = renderToStaticMarkup(
      <AvailabilityBadge
        availability={{ kind: "on_loan", until: "2026-12-05", overdue: true }}
      />,
    );
    const onLoan = renderToStaticMarkup(
      <AvailabilityBadge
        availability={{ kind: "on_loan", until: "2026-12-12", overdue: false }}
      />,
    );
    expect(overdue).toContain('data-variant="destructive"');
    expect(onLoan).not.toContain('data-variant="destructive"');
  });
});
