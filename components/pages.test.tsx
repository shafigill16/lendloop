// The pages rendered on the server, in each state they can be in: the tools pages and the loan
// pages. Convex and the router are replaced by stand-ins that answer from `mock`, so no network
// or browser is needed. Pakistan time, UTC+5, where the day can differ from the day in UTC.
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
  params: { toolId: "k17abc", loanId: "j57abc" },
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

import LoanPage from "@/app/loans/[loanId]/page";
import IncomingPage from "@/app/me/incoming/page";
import ListingsPage from "@/app/me/listings/page";
import RequestsPage from "@/app/me/requests/page";
import ToolPage from "@/app/tools/[toolId]/page";
import ToolsPage from "@/app/tools/page";
import type { Id } from "@/convex/_generated/dataModel";
import type { ToolSummary } from "@/convex/tools";
import { aLoan } from "@/components/loans/loan.fixtures";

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
  mock.params = { toolId: "k17abc", loanId: "j57abc" };
  mock.search = new URLSearchParams();
});

describe.each([
  { name: "tools", page: <ToolsPage />, loading: "Loading tools" },
  { name: "tool", page: <ToolPage />, loading: "Loading tool" },
  { name: "my listings", page: <ListingsPage />, loading: "Loading your listings" },
  { name: "my requests", page: <RequestsPage />, loading: "Loading your requests" },
  {
    name: "incoming requests",
    page: <IncomingPage />,
    loading: "Loading incoming requests",
  },
  { name: "loan", page: <LoanPage />, loading: "Loading request" },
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
    expect(asked("loans:myRequests")).toEqual([]);
    expect(asked("loans:incoming")).toEqual([]);
    expect(asked("loans:get")).toEqual([]);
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

const OWNER = { isOwner: true, isBorrower: false } as const;
const NEITHER = { isOwner: false, isBorrower: false } as const;
const loanId = (id: string) => id as Id<"loans">;

// The headings of the lists on the page, in the order they are drawn.
const headings = (html: string) =>
  [...html.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map(([, heading]) => heading);

describe("the my requests page", () => {
  test("groups the requests under Waiting, Active and Past", () => {
    mock.answers["loans:myRequests"] = [
      aLoan({ _id: loanId("j1"), toolName: "Drill", status: "requested" }),
      aLoan({ _id: loanId("j2"), toolName: "Ladder", status: "approved" }),
      aLoan({ _id: loanId("j3"), toolName: "Saw", status: "returned" }),
      aLoan({ _id: loanId("j4"), toolName: "Rake", status: "declined" }),
    ];
    const { html, text } = render(<RequestsPage />);
    expect(headings(html)).toEqual(["Waiting", "Active", "Past"]);
    for (const tool of ["Drill", "Ladder", "Saw", "Rake"]) {
      expect(text).toContain(tool);
    }
    expect(asked("loans:myRequests")).toHaveLength(1);
  });

  test("shows each request with its lender, its days and where it stands", () => {
    mock.answers["loans:myRequests"] = [aLoan()];
    const { html, text } = render(<RequestsPage />);
    expect(text).toContain("My requests");
    expect(text).toContain("Cordless drill");
    expect(text).toContain("Lender Ada");
    expect(text).toContain("21 Dec 2026 to 24 Dec 2026");
    expect(text).toContain("Requested");
    expect(text).toContain("Cancel request");
    expect(html).toContain('href="/loans/j57abc"');
  });

  // Review Focus 4: a request on a listing that has since come down stays in the history.
  test("keeps a request on a removed listing, and says the listing is gone", () => {
    mock.answers["loans:myRequests"] = [
      aLoan({ status: "returned", toolRemoved: true }),
    ];
    const { text } = render(<RequestsPage />);
    expect(text).toContain("Cordless drill");
    expect(text).toContain("Removed listing");
    expect(text).toContain("Past");
  });

  test("invites a first request when there are none", () => {
    mock.answers["loans:myRequests"] = [];
    const { html, text } = render(<RequestsPage />);
    expect(text).toContain("You haven't asked to borrow anything yet.");
    expect(text).toContain("Browse tools");
    expect(html).toContain('href="/tools"');
    expect(headings(html)).toEqual([]);
  });

  test("is loading until the requests arrive", () => {
    const { text } = render(<RequestsPage />);
    expect(text).toContain("Loading your requests");
    expect(text).not.toContain("You haven't asked");
  });
});

describe("the incoming requests page", () => {
  test("lets the owner answer a waiting request, and shows the borrower", () => {
    mock.answers["loans:incoming"] = [aLoan(OWNER)];
    const { html, text } = render(<IncomingPage />);
    expect(text).toContain("Incoming requests");
    expect(headings(html)).toEqual(["Waiting"]);
    expect(text).toContain("Borrower Bob");
    expect(text).not.toContain("Ada");
    expect(text).toContain("Approve");
    expect(text).toContain("Decline");
    expect(asked("loans:incoming")).toHaveLength(1);
  });

  test("groups the requests under Waiting, Active and Past", () => {
    mock.answers["loans:incoming"] = [
      aLoan({ ...OWNER, _id: loanId("j1"), status: "requested" }),
      aLoan({ ...OWNER, _id: loanId("j2"), status: "approved" }),
      aLoan({ ...OWNER, _id: loanId("j3"), status: "cancelled" }),
    ];
    const { html, text } = render(<IncomingPage />);
    expect(headings(html)).toEqual(["Waiting", "Active", "Past"]);
    // Only the loan that is out can be marked returned.
    expect(text).toContain("Mark returned");
    expect(html.match(/>Mark returned</g)).toHaveLength(1);
  });

  test("says so when nobody has asked", () => {
    mock.answers["loans:incoming"] = [];
    const { html, text } = render(<IncomingPage />);
    expect(text).toContain("Nobody has asked to borrow your tools yet.");
    expect(html).toContain('href="/me/listings"');
  });

  test("is loading until the requests arrive", () => {
    const { text } = render(<IncomingPage />);
    expect(text).toContain("Loading incoming requests");
  });
});

describe("the loan page", () => {
  const buttons = (html: string) =>
    [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map(([, inner]) =>
      inner.replace(/<[^>]*>/g, "").trim(),
    );

  test("shows the tool, the days, both people and where it stands", () => {
    mock.answers["loans:get"] = aLoan({ status: "approved" });
    const { text } = render(<LoanPage />);
    expect(text).toContain("Cordless drill");
    expect(text).toContain("21 Dec 2026 to 24 Dec 2026 (4 days)");
    expect(text).toContain("Lender Ada");
    expect(text).toContain("Borrower Bob (you)");
    expect(text).toContain("Approved");
    expect(asked("loans:get")).toEqual([{ loanId: "j57abc" }]);
  });

  test("marks the viewer as the lender when they are", () => {
    mock.answers["loans:get"] = aLoan({ ...OWNER, status: "approved" });
    const { text } = render(<LoanPage />);
    expect(text).toContain("Lender Ada (you)");
    expect(text).toContain("Borrower Bob");
    expect(text).not.toContain("Bob (you)");
  });

  test("has a section for the automation activity, empty for now", () => {
    mock.answers["loans:get"] = aLoan();
    const { text } = render(<LoanPage />);
    expect(text).toContain("Automation activity");
    expect(text).toContain("Notifications will appear here.");
  });

  test("offers the lender Approve and Decline while the request waits", () => {
    mock.answers["loans:get"] = aLoan(OWNER);
    expect(buttons(render(<LoanPage />).html)).toEqual(["Approve", "Decline"]);
  });

  test("offers the borrower only Cancel request while it waits", () => {
    mock.answers["loans:get"] = aLoan();
    expect(buttons(render(<LoanPage />).html)).toEqual(["Cancel request"]);
  });

  test("offers the lender Mark returned once it is approved", () => {
    mock.answers["loans:get"] = aLoan({ ...OWNER, status: "approved" });
    expect(buttons(render(<LoanPage />).html)).toEqual(["Mark returned"]);
  });

  test("offers nobody a button once it is over", () => {
    for (const status of ["declined", "cancelled", "returned"] as const) {
      mock.answers["loans:get"] = aLoan({ ...OWNER, status });
      expect(buttons(render(<LoanPage />).html)).toEqual([]);
    }
  });

  test("offers an admin looking at someone else's loan no buttons", () => {
    mock.answers["loans:get"] = aLoan(NEITHER);
    const { html, text } = render(<LoanPage />);
    expect(buttons(html)).toEqual([]);
    expect(text).toContain("Lender Ada");
    expect(text).toContain("Borrower Bob");
    expect(text).not.toContain("(you)");
  });

  test("says when the loan is overdue", () => {
    mock.answers["loans:get"] = aLoan({ status: "approved", overdue: true });
    expect(render(<LoanPage />).text).toContain("Overdue");
    mock.answers["loans:get"] = aLoan({ status: "approved" });
    expect(render(<LoanPage />).text).not.toContain("Overdue");
  });

  test("links to the listing, unless it has been taken down", () => {
    mock.answers["loans:get"] = aLoan();
    const live = render(<LoanPage />);
    expect(live.html).toContain('href="/tools/k17abc"');
    expect(live.text).not.toContain("Removed listing");

    mock.answers["loans:get"] = aLoan({ toolRemoved: true });
    const removed = render(<LoanPage />);
    expect(removed.html).not.toContain('href="/tools/k17abc"');
    expect(removed.text).toContain("Removed listing");
    expect(removed.text).toContain("Cordless drill");
  });

  test("goes back to the list the person works from", () => {
    mock.answers["loans:get"] = aLoan();
    expect(render(<LoanPage />).html).toContain('href="/me/requests"');
    mock.answers["loans:get"] = aLoan(OWNER);
    expect(render(<LoanPage />).html).toContain('href="/me/incoming"');
    mock.answers["loans:get"] = aLoan(NEITHER);
    expect(render(<LoanPage />).html).toContain('href="/admin"');
  });

  test("says the request isn't available when there is none", () => {
    mock.answers["loans:get"] = null;
    const { html, text } = render(<LoanPage />);
    expect(text).toContain("This request isn't available.");
    expect(html).toContain('href="/me/requests"');
    expect(buttons(html)).toEqual([]);
  });

  // useQuery would throw this into the page; the page reads it as a request that is not there.
  test("says the same for an address that is not a loan id", () => {
    mock.params = { toolId: "k17abc", loanId: "not-an-id" };
    mock.answers["loans:get"] = new Error("Server Error");
    const { text } = render(<LoanPage />);
    expect(text).toContain("This request isn't available.");
    expect(text).not.toContain("Server Error");
    expect(asked("loans:get")).toEqual([{ loanId: "not-an-id" }]);
  });

  test("is loading until the loan arrives", () => {
    const { text } = render(<LoanPage />);
    expect(text).toContain("Loading request");
    expect(text).not.toContain("isn't available");
  });
});
