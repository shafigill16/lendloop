// The tools pages rendered on the server, in each state they can be in. Convex and the router
// are replaced by stand-ins that answer from `mock`, so no network or browser is needed.
// Pakistan time, UTC+5, where the day can differ from the day in UTC.
process.env.TZ = "Asia/Karachi";

import type { ReactElement, ReactNode } from "react";
import { getFunctionName } from "convex/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mock = vi.hoisted(() => ({
  auth: "ready" as "loading" | "signedOut" | "ready",
  // What each query answers, by function name. Absent means "still loading".
  answers: {} as Record<string, unknown>,
  // Every query the pages asked, in order.
  asked: [] as Array<{ name: string; args: unknown }>,
  params: { toolId: "k17abc" },
  search: new URLSearchParams(),
}));

vi.mock("convex/react", () => ({
  Authenticated: ({ children }: { children: ReactNode }) =>
    mock.auth === "ready" ? children : null,
  AuthLoading: ({ children }: { children: ReactNode }) =>
    mock.auth === "loading" ? children : null,
  Unauthenticated: ({ children }: { children: ReactNode }) =>
    mock.auth === "signedOut" ? children : null,
  useConvexAuth: () => ({
    isLoading: mock.auth === "loading",
    isAuthenticated: mock.auth === "ready",
  }),
  useQuery: (ref: never, args: unknown) => {
    const name = getFunctionName(ref);
    mock.asked.push({ name, args });
    return args === "skip" ? undefined : mock.answers[name];
  },
  useQueries: (
    queries: Record<string, { query: never; args: unknown }>,
  ) =>
    Object.fromEntries(
      Object.entries(queries).map(([key, { query, args }]) => {
        const name = getFunctionName(query);
        mock.asked.push({ name, args });
        return [key, mock.answers[name]];
      }),
    ),
  useMutation: () => vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => mock.params,
  useSearchParams: () => mock.search,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/tools",
}));

import ListingsPage from "@/app/me/listings/page";
import ToolPage from "@/app/tools/[toolId]/page";
import ToolsPage from "@/app/tools/page";
import type { Id } from "@/convex/_generated/dataModel";
import type { ToolSummary } from "@/convex/tools";

const SIGN_IN = "Sign in to lend or borrow";

const me = {
  _id: "u1",
  firstName: "Bob",
  role: "user",
  trustedLender: false,
  hasEmail: true,
};

const tool = (changes: Partial<ToolSummary> = {}): ToolSummary => ({
  _id: "k17abc" as Id<"tools">,
  name: "Cordless drill",
  category: "power-tools",
  condition: "good",
  description: "18V, two batteries.",
  ownerFirstName: "Ada",
  ownerTrusted: true,
  availability: { kind: "available" },
  isMine: false,
  ...changes,
});

// The page as markup, and as the words a person would read in it.
function render(page: ReactElement) {
  const html = renderToStaticMarkup(page);
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return { html, text };
}

const asked = (name: string) =>
  mock.asked.filter((call) => call.name === name).map((call) => call.args);

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  mock.auth = "ready";
  mock.answers = { "users:me": me };
  mock.asked = [];
  mock.params = { toolId: "k17abc" };
  mock.search = new URLSearchParams();
});

describe.each([
  { name: "tools", page: <ToolsPage />, loading: "Loading tools" },
  { name: "tool", page: <ToolPage />, loading: "Loading tool" },
  { name: "my listings", page: <ListingsPage />, loading: "Loading your listings" },
])("the $name page, before there is anything to show", ({ page, loading }) => {
  test("is loading while sign-in is being checked", () => {
    mock.auth = "loading";
    const { text } = render(page);
    expect(text).toContain(loading);
    expect(text).not.toContain(SIGN_IN);
  });

  test("asks someone who is signed out to sign in, and asks the server nothing", () => {
    mock.auth = "signedOut";
    const { text } = render(page);
    expect(text).toContain(SIGN_IN);
    expect(mock.asked).toEqual([]);
  });

  // Review Focus 2. Right after sign-up users.me is null until users.store has run. The pages
  // wait, and do not ask for anything that would be refused until then.
  test("is loading, not an error, right after sign-up", () => {
    mock.answers = { "users:me": null };
    const { text } = render(page);
    expect(text).toContain(loading);
    expect(text).not.toContain(SIGN_IN);
    expect(asked("tools:list")).toEqual([]);
    expect(asked("tools:get")).toEqual([]);
    expect(asked("tools:mine")).toEqual([]);
  });
});

describe("the tools page", () => {
  test("lists every tool with its lender and availability", () => {
    mock.answers["tools:list"] = [
      tool(),
      tool({ _id: "k2" as Id<"tools">, name: "Hedge trimmer", isMine: true }),
    ];
    const { text } = render(<ToolsPage />);
    expect(text).toContain("Cordless drill");
    expect(text).toContain("Hedge trimmer");
    expect(text).toContain("2 tools");
    expect(text).toContain("Lent by Ada");
    expect(text).toContain("Trusted Lender");
    expect(text).toContain("Yours");
    expect(text).toContain("Available");
  });

  test("asks for every category unless the address names one", () => {
    mock.answers["tools:list"] = [];
    render(<ToolsPage />);
    expect(asked("tools:list")).toEqual([{}]);
  });

  test("passes a category from the address to the query", () => {
    mock.search = new URLSearchParams("category=garden");
    mock.answers["tools:list"] = [];
    const { text } = render(<ToolsPage />);
    expect(asked("tools:list")).toEqual([{ category: "garden" }]);
    expect(text).toContain("Nothing is listed under Garden yet.");
    expect(text).toContain("Show all tools");
  });

  // The list query throws for a category it does not know.
  test("reads a category it does not know as All", () => {
    mock.search = new URLSearchParams("category=bogus");
    mock.answers["tools:list"] = [];
    const { text } = render(<ToolsPage />);
    expect(asked("tools:list")).toEqual([{}]);
    expect(text).toContain("No tools have been listed yet.");
  });

  test("says so when there are no tools at all", () => {
    mock.answers["tools:list"] = [];
    const { text } = render(<ToolsPage />);
    expect(text).toContain("No tools have been listed yet.");
    expect(text).toContain("0 tools");
  });

  test("is loading until the list arrives", () => {
    const { text } = render(<ToolsPage />);
    expect(text).toContain("Loading tools");
  });
});

describe("the tool page", () => {
  test("shows the tool, and the form to ask to borrow it", () => {
    mock.answers["tools:get"] = tool();
    const { text } = render(<ToolPage />);
    expect(text).toContain("Cordless drill");
    expect(text).toContain("Lent by Ada");
    expect(text).toContain("Ask to borrow");
    expect(text).toContain("Send request");
    expect(text).not.toContain("This is your listing");
    expect(asked("tools:get")).toEqual([{ toolId: "k17abc" }]);
  });

  test("shows the owner their own listing instead of the form", () => {
    mock.answers["tools:get"] = tool({ isMine: true });
    const { text } = render(<ToolPage />);
    expect(text).toContain("This is your listing");
    expect(text).not.toContain("Send request");
    expect(text).not.toContain("Ask to borrow");
  });

  test("says the listing isn't available when there is none", () => {
    mock.answers["tools:get"] = null;
    const { text } = render(<ToolPage />);
    expect(text).toContain("This listing isn't available.");
    expect(text).not.toContain("Send request");
  });

  // useQuery would throw this into the page; the page reads it as a listing that is not there.
  test("says the same for an address that is not a tool id", () => {
    mock.answers["tools:get"] = new Error("Server Error");
    const { text } = render(<ToolPage />);
    expect(text).toContain("This listing isn't available.");
    expect(text).not.toContain("Server Error");
  });

  test("is loading until the tool arrives", () => {
    const { text } = render(<ToolPage />);
    expect(text).toContain("Loading tool");
  });

  // 00:30 on 21 Dec in Pakistan is still 20 Dec in UTC. The first day to pick is the 21st: the
  // borrower's own date, which the server will also accept.
  test("opens the day picker from today, and greys out the days before", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 21, 0, 30));
    mock.answers["tools:get"] = tool();
    const { html } = render(<ToolPage />);
    const open = (day: string) =>
      new RegExp(`<td[^>]*data-day="${day}"(?![^>]*data-disabled)`).test(html);
    const off = (day: string) =>
      new RegExp(`<td[^>]*data-day="${day}"[^>]*data-disabled="true"`).test(html);
    expect(off("2026-12-19")).toBe(true);
    expect(off("2026-12-20")).toBe(true);
    expect(open("2026-12-21")).toBe(true);
    expect(open("2026-12-22")).toBe(true);
    expect(open("2026-12-31")).toBe(true);
  });
});

describe("the my listings page", () => {
  const mine = (changes: Record<string, unknown> = {}) => ({
    ...tool({ isMine: true }),
    pendingCount: 0,
    ...changes,
  });

  test("shows each listing with its availability and pending requests", () => {
    mock.answers["tools:mine"] = [
      mine(),
      mine({
        _id: "k2",
        name: "Ladder",
        pendingCount: 2,
        availability: { kind: "on_loan", until: "2026-12-12", overdue: false },
      }),
      mine({
        _id: "k3",
        name: "Saw",
        pendingCount: 1,
        availability: { kind: "booked", from: "2026-12-30" },
      }),
    ];
    const { html, text } = render(<ListingsPage />);
    expect(text).toContain("New listing");
    expect(text).toContain("No pending requests");
    expect(text).toContain("2 pending requests");
    expect(text).toContain("1 pending request");
    expect(text).toContain("On loan until 12 Dec");
    expect(text).toContain("Booked from 30 Dec");
    // Several rows have the same buttons, so each one says which tool it is for.
    expect(html).toContain('aria-label="Edit Ladder"');
    expect(html).toContain('aria-label="Remove Ladder"');
  });

  test("invites a first listing when there are none", () => {
    mock.answers["tools:mine"] = [];
    const { text } = render(<ListingsPage />);
    expect(text).toContain("You haven't listed any tools yet.");
    expect(text).toContain("List your first tool");
  });

  test("is loading until the listings arrive", () => {
    const { text } = render(<ListingsPage />);
    expect(text).toContain("Loading your listings");
  });
});
