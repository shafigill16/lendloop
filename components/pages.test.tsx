// The pages rendered on the server, in each state they can be in: the tools pages, the loan
// pages and the admin page with its four tabs. Convex and the router are replaced by stand-ins
// that answer from `mock`, so no network or browser is needed. Pakistan time, UTC+5, where the
// day can differ from the day in UTC.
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

import AdminPage from "@/app/admin/page";
import LoanPage from "@/app/loans/[loanId]/page";
import IncomingPage from "@/app/me/incoming/page";
import ListingsPage from "@/app/me/listings/page";
import RequestsPage from "@/app/me/requests/page";
import ToolPage from "@/app/tools/[toolId]/page";
import ToolsPage from "@/app/tools/page";
import type { Id } from "@/convex/_generated/dataModel";
import type { AdminTool, AdminUser, AuditEntry } from "@/convex/admin";
import type { ToolSummary } from "@/convex/tools";
import { AdminLoans } from "@/components/admin/AdminLoans";
import { AdminUsers } from "@/components/admin/AdminUsers";
import { AuditLogTable } from "@/components/admin/AuditLogTable";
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

// Every admin-only query the page asked, by name. A member who is not an admin must ask none.
const adminQueries = () =>
  mock.asked.map((call) => call.name).filter((name) => name.startsWith("admin:"));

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
  { name: "admin", page: <AdminPage />, loading: "Loading page" },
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

  // Right after sign-up, users.me is null until users.store has run. The pages wait, and do not
  // ask for anything that would be refused until then.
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
    expect(adminQueries()).toEqual([]);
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

  // The server counts days in UTC, and someone far from it could otherwise read a date as their
  // own. The line sits with the calendar, before the button that sends the request.
  test("says the dates are in UTC, beside the calendar", () => {
    mock.answers["tools:get"] = tool();
    const { html, text } = render(<ToolPage />);
    expect(text).toContain("Dates are in UTC.");
    expect(html.indexOf("Dates are in UTC.")).toBeGreaterThan(
      html.indexOf('data-slot="calendar"'),
    );
    expect(html.indexOf("Dates are in UTC.")).toBeLessThan(
      html.indexOf("Send request"),
    );
  });

  test("tells the borrower how far ahead and for how long they can ask", () => {
    mock.answers["tools:get"] = tool();
    const { text } = render(<ToolPage />);
    expect(text).toContain("up to 30 days");
    expect(text).toContain("up to 365 days from today");
    expect(text).toContain("Ada decides");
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

  // A request on a listing that has since come down stays in the history.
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
      aLoan({ ...OWNER, _id: loanId("j2"), status: "approved", started: true }),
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

  test("offers the lender Call off until the loan starts, and Mark returned from then on", () => {
    mock.answers["loans:get"] = aLoan({ ...OWNER, status: "approved" });
    expect(buttons(render(<LoanPage />).html)).toEqual(["Call off"]);
    mock.answers["loans:get"] = aLoan({
      ...OWNER,
      status: "approved",
      started: true,
    });
    expect(buttons(render(<LoanPage />).html)).toEqual(["Mark returned"]);
  });

  test("offers the borrower Cancel booking until the loan starts, and nothing from then on", () => {
    mock.answers["loans:get"] = aLoan({ status: "approved" });
    expect(buttons(render(<LoanPage />).html)).toEqual(["Cancel booking"]);
    mock.answers["loans:get"] = aLoan({ status: "approved", started: true });
    expect(buttons(render(<LoanPage />).html)).toEqual([]);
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
    mock.answers["loans:get"] = aLoan({
      status: "approved",
      started: true,
      overdue: true,
    });
    expect(render(<LoanPage />).text).toContain("Overdue");
    mock.answers["loans:get"] = aLoan({ status: "approved", started: true });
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

const admin = { ...me, _id: "u9", firstName: "Zed", role: "admin" };

// A listing as an admin sees it: Ada Lovelace's drill, up.
const adminTool = (changes: Partial<AdminTool> = {}): AdminTool => ({
  ...tool(),
  ownerName: "Ada Lovelace",
  ...changes,
});

const member = (changes: Partial<AdminUser> = {}): AdminUser => ({
  _id: "u17abc" as Id<"users">,
  name: "Ada Lovelace",
  firstName: "Ada",
  role: "user",
  trustedLender: false,
  listingCount: 0,
  ...changes,
});

// Logged at 10:45 UTC, which is 15:45 in Pakistan. The server's times carry a fraction.
const entry = (changes: Partial<AuditEntry> = {}): AuditEntry => ({
  _id: "a1" as Id<"auditLog">,
  at: Date.UTC(2026, 11, 9, 10, 45) + 0.5,
  actorName: "Zed Admin",
  action: "tool.removed",
  targetType: "tool",
  targetId: "k2raw0id",
  targetLabel: "Hedge trimmer",
  reason: "Not a real tool.",
  ...changes,
});

// The page's tab buttons, in order, and which one is open.
const tabs = (html: string) =>
  [...html.matchAll(/<button[^>]*role="tab"[^>]*>([^<]*)<\/button>/g)].map(
    ([tag, name]) => ({ name, selected: tag.includes('aria-selected="true"') }),
  );

// The opening tags of the switches on the page.
const switches = (html: string) =>
  [...html.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map(([tag]) => tag);

// The words in each badge in some markup, in order. The words on the page are not enough to show
// a badge is there: the admin page's own intro says "Trusted Lenders".
const badges = (html: string) =>
  [...html.matchAll(/<span data-slot="badge"[^>]*>([\s\S]*?)<\/span>/g)].map(
    ([, inner]) => inner.replace(/<[^>]*>/g, "").trim(),
  );

describe("the admin page for a member who is not an admin", () => {
  // A page that does not exist has no explanation, and gives no hint of an admin area.
  test("says the page is not found, and nothing of why", () => {
    const { html, text } = render(<AdminPage />);
    expect(text).toContain("Page not found");
    expect(text).not.toMatch(/admin|listings|loans|users|audit|forbidden|permission/i);
    expect(html).not.toContain('role="tab"');
    expect(html).toContain('href="/"');
  });

  test("asks no admin query at all", () => {
    render(<AdminPage />);
    expect(adminQueries()).toEqual([]);
  });
});

describe("the admin page for an admin", () => {
  beforeEach(() => {
    mock.answers["users:me"] = admin;
  });

  test("offers the four tabs, and opens on the listings", () => {
    const { html, text } = render(<AdminPage />);
    expect(tabs(html)).toEqual([
      { name: "Listings", selected: true },
      { name: "Loans", selected: false },
      { name: "Users", selected: false },
      { name: "Audit log", selected: false },
    ]);
    expect(text).toContain("Admin");
    expect(text).not.toContain("Page not found");
  });

  // Only the open tab is mounted, so the others do not ask the server for anything yet.
  test("asks only for what the open tab shows", () => {
    render(<AdminPage />);
    expect(adminQueries()).toEqual(["admin:tools"]);
  });

  test("is a skeleton until the listings arrive", () => {
    const { html, text } = render(<AdminPage />);
    expect(text).toContain("Loading listings");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("<table");
  });
});

describe("the listings tab", () => {
  beforeEach(() => {
    mock.answers["users:me"] = admin;
  });

  const removed = adminTool({
    _id: "k2" as Id<"tools">,
    name: "Hedge trimmer",
    ownerName: "Bo Peep",
    ownerTrusted: false,
    // Nothing is out on it, so its availability still says "available".
    availability: { kind: "available" },
    removedAt: Date.UTC(2026, 11, 8, 10, 0),
    removedReason: "Not a real tool.",
  });

  test("shows each listing with its owner's whole name and where it stands", () => {
    mock.answers["admin:tools"] = [
      adminTool(),
      adminTool({
        _id: "k3" as Id<"tools">,
        name: "Ladder",
        ownerTrusted: false,
        availability: { kind: "on_loan", until: "2026-12-12", overdue: false },
      }),
    ];
    const { html, text } = render(<AdminPage />);
    expect(text).toContain("Cordless drill");
    expect(text).toContain("Power tools");
    expect(text).toContain("Ada Lovelace");
    expect(text).toContain("Available");
    expect(text).toContain("On loan until 12 Dec");
    // The badge is looked for as an element, in the row of the listing whose owner is trusted, and
    // not in the row of the one whose owner is not.
    const [drill, ladder] = html.split("<tr").slice(2);
    expect(badges(drill)).toContain("Trusted Lender");
    expect(badges(ladder)).not.toContain("Trusted Lender");
    expect(html).toContain('href="/tools/k17abc"');
    expect(html).toContain('aria-label="Remove Cordless drill"');
    expect(html).toContain('aria-label="Remove Ladder"');
  });

  // A removed listing's availability says "available" when nothing is out, so the page has to
  // read removedAt to know it is gone.
  test("shows a removed listing as removed, from removedAt, with when and why", () => {
    mock.answers["admin:tools"] = [adminTool(), removed];
    const { html, text } = render(<AdminPage />);
    expect(html.match(/>Removed<\/span>/g)).toHaveLength(1);
    expect(text).toContain("8 Dec 2026, 15:00");
    expect(text).toContain("Reason: Not a real tool.");
    // Only the listing that is up is called available.
    expect(text.match(/Available/g)).toHaveLength(1);
  });

  test("offers Remove and a link on a listing that is up, and neither on one that is gone", () => {
    mock.answers["admin:tools"] = [adminTool(), removed];
    const { html } = render(<AdminPage />);
    expect(html).toContain('aria-label="Remove Cordless drill"');
    expect(html).toContain('href="/tools/k17abc"');
    expect(html).not.toContain('aria-label="Remove Hedge trimmer"');
    expect(html).not.toContain('href="/tools/k2"');
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(1);
  });

  test("hides removed listings until Show removed is on", () => {
    mock.answers["admin:tools"] = [adminTool()];
    const { html } = render(<AdminPage />);
    expect(asked("admin:tools")).toEqual([{ includeRemoved: false }]);
    const [toggle] = switches(html);
    expect(switches(html)).toHaveLength(1);
    expect(toggle).toContain('aria-checked="false"');
    // The visible words name the switch: the label points at it.
    const id = /id="([^"]*)"/.exec(toggle)?.[1];
    expect(html).toContain(`for="${id}"`);
    expect(html).toMatch(/<label[^>]*>Show removed<\/label>/);
  });

  test("says so when no listing is up", () => {
    mock.answers["admin:tools"] = [];
    const { html, text } = render(<AdminPage />);
    expect(text).toContain("No listings are up right now.");
    expect(html).not.toContain("<table");
  });
});

describe("the loans tab", () => {
  test("lists every loan with both members' first names, its days and where it stands", () => {
    mock.answers["admin:loans"] = [
      aLoan({
        _id: loanId("j1"),
        status: "approved",
        overdue: true,
        isBorrower: false,
      }),
      aLoan({
        _id: loanId("j2"),
        toolName: "Ladder",
        ownerFirstName: "Cy",
        borrowerFirstName: "Di",
        status: "returned",
        toolRemoved: true,
        isBorrower: false,
      }),
    ];
    const { html, text } = render(<AdminLoans />);
    expect(text).toContain("2 loans");
    expect(text).toContain("Cordless drill Ada Bob 21 Dec 2026 to 24 Dec 2026");
    expect(text).toContain("Approved Overdue");
    expect(text).toContain("Ladder");
    expect(text).toContain("Removed listing");
    expect(text).toContain("Cy Di");
    expect(text).toContain("Returned");
    expect(html).toContain('href="/loans/j1"');
    expect(html).toContain('href="/loans/j2"');
  });

  test("asks for every status until one is chosen", () => {
    mock.answers["admin:loans"] = [];
    const { html } = render(<AdminLoans />);
    expect(asked("admin:loans")).toEqual([{}]);
    expect(html).toMatch(/<label[^>]*>Status<\/label>/);
  });

  test("says so when there are no loans", () => {
    mock.answers["admin:loans"] = [];
    const { html, text } = render(<AdminLoans />);
    expect(text).toContain("There are no loans yet.");
    expect(text).toContain("0 loans");
    expect(html).not.toContain("<table");
  });

  test("is loading until the loans arrive", () => {
    const { text } = render(<AdminLoans />);
    expect(text).toContain("Loading loans");
    expect(text).not.toContain("There are no loans yet.");
  });
});

describe("the users tab", () => {
  test("lists each member by whole name with their role, their listings and a Trusted Lender switch", () => {
    mock.answers["admin:users"] = [
      member({ _id: "u9" as Id<"users">, name: "Zed Admin", role: "admin" }),
      member({ trustedLender: true, listingCount: 2 }),
    ];
    const { html, text } = render(<AdminUsers />);
    expect(text).toContain("Name Role Listings Trusted Lender");
    expect(text).toContain("Zed Admin Admin 0");
    expect(text).toContain("Ada Lovelace User 2");
    const [zed, ada] = switches(html);
    expect(switches(html)).toHaveLength(2);
    expect(zed).toContain('aria-label="Trusted Lender: Zed Admin"');
    expect(zed).toContain('aria-checked="false"');
    expect(ada).toContain('aria-label="Trusted Lender: Ada Lovelace"');
    expect(ada).toContain('aria-checked="true"');
  });

  test("shows no email", () => {
    mock.answers["admin:users"] = [member()];
    expect(render(<AdminUsers />).text).not.toContain("@");
  });

  test("is loading until the members arrive", () => {
    const { text } = render(<AdminUsers />);
    expect(text).toContain("Loading users");
  });
});

describe("the audit log tab", () => {
  test("shows when, who, what, to what and why, by name and not by id", () => {
    mock.answers["admin:auditLog"] = [
      entry(),
      entry({
        _id: "a2" as Id<"auditLog">,
        actorName: "Operator",
        action: "user.admin_granted",
        targetType: "user",
        targetId: "u9raw0id",
        targetLabel: "Zed Admin",
        reason: undefined,
      }),
    ];
    const { html, text } = render(<AuditLogTable />);
    expect(text).toContain("Time Who Action Target Reason");
    expect(text).toContain(
      "9 Dec 2026, 15:45 Zed Admin Listing removed Listing Hedge trimmer Not a real tool.",
    );
    expect(text).toContain(
      "9 Dec 2026, 15:45 Operator Admin granted User Zed Admin",
    );
    // No reason is a dash for the eyes and these words for a screen reader.
    expect(text).toContain("No reason given");
    // The exact moment, for software; the fraction of a millisecond is dropped.
    expect(html).toMatch(/datetime="2026-12-09T10:45:00\.000Z"/i);
    expect(html).not.toContain("k2raw0id");
    expect(html).not.toContain("u9raw0id");
  });

  test("keeps the order the server gave, newest first", () => {
    mock.answers["admin:auditLog"] = [
      entry({ targetLabel: "Newer", at: Date.UTC(2026, 11, 9, 12, 0) }),
      entry({
        _id: "a2" as Id<"auditLog">,
        targetLabel: "Older",
        at: Date.UTC(2026, 11, 8, 12, 0),
      }),
    ];
    const { text } = render(<AuditLogTable />);
    expect(text.indexOf("Newer")).toBeGreaterThan(-1);
    expect(text.indexOf("Newer")).toBeLessThan(text.indexOf("Older"));
  });

  test("names a target that is gone as the server did", () => {
    mock.answers["admin:auditLog"] = [entry({ targetLabel: "(deleted)" })];
    expect(render(<AuditLogTable />).text).toContain("Listing (deleted)");
  });

  test("says so when nothing has been logged", () => {
    mock.answers["admin:auditLog"] = [];
    const { html, text } = render(<AuditLogTable />);
    expect(text).toContain("Nothing has been logged yet.");
    expect(html).not.toContain("<table");
  });

  test("is loading until the log arrives", () => {
    const { text } = render(<AuditLogTable />);
    expect(text).toContain("Loading the audit log");
  });
});
