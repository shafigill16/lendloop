import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import type { ToolSummary } from "@/convex/tools";
import { ToolForm } from "./ToolForm";

vi.mock("convex/react", () => ({ useMutation: () => vi.fn() }));

const drill: ToolSummary = {
  _id: "k17abc" as Id<"tools">,
  name: "Cordless drill",
  category: "power-tools",
  condition: "good",
  description: "18V, two batteries.",
  ownerFirstName: "Ada",
  ownerTrusted: false,
  availability: { kind: "available" },
  isMine: true,
};

const form = (tool?: ToolSummary) =>
  renderToStaticMarkup(
    <ToolForm tool={tool} onDone={() => {}} onCancel={() => {}} />,
  );

// The submit button's opening tag and label, e.g. `<button ... disabled="">List tool</button>`.
const submitButton = (html: string) =>
  /<button[^>]*type="submit"[^>]*>[^<]*<\/button>/.exec(html)?.[0] ?? "";

describe("ToolForm for a new listing", () => {
  test("asks for a name, category, condition and description", () => {
    const html = form();
    for (const label of ["Name", "Category", "Condition", "Description"]) {
      expect(html).toContain(`>${label}</label>`);
    }
  });

  test("counts the description against its 280 character limit", () => {
    expect(form()).toContain(">0/280</p>");
  });

  test("stops typing at the limits for the name and the description", () => {
    const html = form();
    expect(html).toContain('maxLength="60"');
    expect(html).toContain('maxLength="280"');
  });

  test("keeps the button off until there is a listing to send", () => {
    const button = submitButton(form());
    expect(button).toContain("List tool");
    expect(button).toContain('disabled=""');
  });
});

describe("ToolForm for an existing listing", () => {
  test("starts from what is saved", () => {
    const html = form(drill);
    expect(html).toContain('value="Cordless drill"');
    expect(html).toContain("18V, two batteries.");
    expect(html).toContain(">19/280</p>");
  });

  test("offers to save, with the button on", () => {
    const button = submitButton(form(drill));
    expect(button).toContain("Save changes");
    expect(button).not.toContain('disabled=""');
  });
});
