import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import { LOAN_STATUSES } from "@/convex/lib/constants";
import type { LoanView } from "@/convex/loans";
import { groupLoans, LoanList } from "./LoanList";
import { aLoan } from "./loan.fixtures";

vi.mock("convex/react", () => ({ useMutation: () => vi.fn() }));

const named = (id: string, changes: Partial<LoanView> = {}) =>
  aLoan({ _id: id as Id<"loans">, toolName: `Tool ${id}`, ...changes });
const ids = (loans: LoanView[]) => loans.map((loan) => loan._id as string);

describe("groupLoans", () => {
  test("puts each status where it belongs", () => {
    const groups = groupLoans(
      LOAN_STATUSES.map((status) => named(status, { status })),
    );
    expect(ids(groups.waiting)).toEqual(["requested"]);
    expect(ids(groups.active)).toEqual(["approved"]);
    expect(ids(groups.past)).toEqual(["declined", "cancelled", "returned"]);
  });

  test("keeps the order it was given within each group", () => {
    const groups = groupLoans([
      named("a", { status: "returned" }),
      named("b", { status: "requested" }),
      named("c", { status: "cancelled" }),
      named("d", { status: "requested" }),
      named("e", { status: "approved" }),
      named("f", { status: "approved" }),
    ]);
    expect(ids(groups.waiting)).toEqual(["b", "d"]);
    expect(ids(groups.active)).toEqual(["e", "f"]);
    expect(ids(groups.past)).toEqual(["a", "c"]);
  });

  // Overdue is a warning on an approved loan, not a status of its own: it is still out.
  test("keeps a loan that is overdue under Active", () => {
    const groups = groupLoans([named("a", { status: "approved", overdue: true })]);
    expect(ids(groups.active)).toEqual(["a"]);
  });

  // History stays whole after a listing comes down: its loans are grouped by status like any other.
  test("groups a loan on a removed listing by its status like any other", () => {
    const groups = groupLoans([
      named("a", { status: "returned", toolRemoved: true }),
      named("b", { status: "approved", toolRemoved: true }),
    ]);
    expect(ids(groups.past)).toEqual(["a"]);
    expect(ids(groups.active)).toEqual(["b"]);
  });

  test("gives three empty groups when there are no loans", () => {
    expect(groupLoans([])).toEqual({ waiting: [], active: [], past: [] });
  });

  test("loses nothing and repeats nothing", () => {
    const loans = LOAN_STATUSES.flatMap((status) => [
      named(`${status}-1`, { status }),
      named(`${status}-2`, { status }),
    ]);
    const groups = groupLoans(loans);
    const all = [...groups.waiting, ...groups.active, ...groups.past];
    expect(ids(all).sort()).toEqual(ids(loans).sort());
  });
});

const list = (loans: LoanView[] | undefined) =>
  renderToStaticMarkup(
    <LoanList
      loans={loans}
      loadingLabel="Loading things"
      empty={<p>Nothing here yet.</p>}
    />,
  );

// Each heading with the tools under it, in the order they are drawn.
function sections(html: string) {
  return [...html.matchAll(/<section[^>]*>([\s\S]*?)<\/section>/g)].map(
    ([, inner]) => ({
      heading: /<h2[^>]*>([^<]*)<\/h2>/.exec(inner)?.[1],
      tools: [...inner.matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map(([, name]) => name),
    }),
  );
}

describe("LoanList", () => {
  test("shows the loans under Waiting, Active and Past, in that order", () => {
    const html = list([
      named("1", { status: "returned" }),
      named("2", { status: "approved" }),
      named("3", { status: "requested" }),
      named("4", { status: "declined" }),
      named("5", { status: "requested" }),
    ]);
    expect(sections(html)).toEqual([
      { heading: "Waiting", tools: ["Tool 3", "Tool 5"] },
      { heading: "Active", tools: ["Tool 2"] },
      { heading: "Past", tools: ["Tool 1", "Tool 4"] },
    ]);
  });

  test("leaves out a heading with nothing under it", () => {
    expect(sections(list([named("1", { status: "approved" })]))).toEqual([
      { heading: "Active", tools: ["Tool 1"] },
    ]);
  });

  test("shows what it was given instead when there are no loans", () => {
    const html = list([]);
    expect(html).toContain("Nothing here yet.");
    expect(html).not.toContain("<section");
    expect(html).not.toContain("<h2");
  });

  test("is a loading state, and not the empty one, until the loans arrive", () => {
    const html = list(undefined);
    expect(html).toContain("Loading things");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("Nothing here yet.");
  });

  test("lists each group as a list, one row to an item", () => {
    const html = list([named("1"), named("2")]);
    expect(html.match(/<ul /g)).toHaveLength(1);
    expect(html.match(/<li>/g)).toHaveLength(2);
  });
});
