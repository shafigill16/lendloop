// The pages rendered on the server, in each state they can be in: the tools pages, the loan
// pages and the admin page with its five tabs. Convex and the router are replaced by stand-ins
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
import type {
  AutomationHealth as Health,
  FailedEmail,
  WorkflowError,
} from "@/convex/automationAdmin";
import { AWAITING_REPORT_MS } from "@/convex/lib/constants";
import type { TimelineEntry } from "@/convex/lib/timeline";
import type { ToolSummary } from "@/convex/tools";
import { AdminLoans } from "@/components/admin/AdminLoans";
import { AdminUsers } from "@/components/admin/AdminUsers";
import { AuditLogTable } from "@/components/admin/AuditLogTable";
import { AutomationHealth } from "@/components/admin/AutomationHealth";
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
// The automation module has one admin-only query, and the timeline beside it is for members.
const adminQueries = () =>
  mock.asked
    .map((call) => call.name)
    .filter(
      (name) => name.startsWith("admin:") || name === "automationAdmin:health",
    );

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
  {
    name: "tool",
    page: <ToolPage />,
    loading: "Loading tool",
    // A visitor who is signed out is shown the tool's name and category when it is in the public list.
    signedOutAsks: ["tools:listPublic"],
  },
  { name: "my listings", page: <ListingsPage />, loading: "Loading your listings" },
  { name: "my requests", page: <RequestsPage />, loading: "Loading your requests" },
  {
    name: "incoming requests",
    page: <IncomingPage />,
    loading: "Loading incoming requests",
  },
  { name: "loan", page: <LoanPage />, loading: "Loading request" },
  { name: "admin", page: <AdminPage />, loading: "Loading page" },
])("the $name page, before there is anything to show", ({
  page,
  loading,
  signedOutAsks = [],
}: {
  page: ReactElement;
  loading: string;
  signedOutAsks?: string[];
}) => {
  test("is loading while sign-in is being checked", () => {
    mock.auth = "loading";
    const { text } = render(page);
    expect(text).toContain(loading);
    expect(text).not.toContain(SIGN_IN);
  });

  test("asks someone who is signed out to sign in, and asks the server nothing but the public list", () => {
    mock.auth = "signedOut";
    const { text } = render(page);
    expect(text).toContain(SIGN_IN);
    expect(mock.asked.map((call) => call.name)).toEqual(signedOutAsks);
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

// Noon on 10 Dec 2026, UTC: what the clock says in the tests of the automation screens, so the
// times they print ("2 minutes ago") are the same on every run.
const NOW = Date.UTC(2026, 11, 10, 12, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("the automation activity on the loan page", () => {
  const line = (changes: Partial<TimelineEntry> = {}): TimelineEntry => ({
    key: "outbox:o1",
    at: NOW - 2 * MINUTE,
    tone: "done",
    text: "Approval email sent to Bob",
    ...changes,
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    mock.answers["loans:get"] = aLoan({ status: "approved" });
  });

  test("asks for the entries of the loan being looked at", () => {
    mock.answers["automationAdmin:timeline"] = [line()];
    render(<LoanPage />);
    expect(asked("automationAdmin:timeline")).toEqual([{ loanId: "j57abc" }]);
  });

  // Nothing is asked of the server for a loan that is not there, or not yet.
  test("does not ask for them until the loan is there", () => {
    mock.answers["loans:get"] = undefined;
    render(<LoanPage />);
    mock.answers["loans:get"] = null;
    render(<LoanPage />);
    expect(asked("automationAdmin:timeline")).toEqual([]);
  });

  test("lists each entry with how long ago it was, in the order the server gave", () => {
    mock.answers["automationAdmin:timeline"] = [
      line({ key: "a", at: NOW - 30_000, text: "Return receipt sent to Bob" }),
      line({ key: "b", at: NOW - 2 * MINUTE }),
      line({ key: "c", at: NOW - 5 * HOUR, text: "Request email sent to Ada" }),
      line({
        key: "d",
        at: NOW - 30 * HOUR,
        text: "Overdue reminder sent to Bob",
      }),
      line({
        key: "e",
        at: NOW - 6 * DAY,
        text: "Cancellation email sent to Ada",
      }),
    ];
    const { html, text } = render(<LoanPage />);
    expect(text).toContain("Automation activity");
    expect(text).toContain("Return receipt sent to Bob just now");
    expect(text).toContain("Approval email sent to Bob 2 minutes ago");
    expect(text).toContain("Request email sent to Ada 5 hours ago");
    expect(text).toContain("Overdue reminder sent to Bob yesterday");
    expect(text).toContain("Cancellation email sent to Ada 6 days ago");
    expect(html.match(/<li[ >]/g)).toHaveLength(5);
    const order = [
      "Return receipt",
      "Approval email",
      "Request email",
      "Overdue",
      "Cancellation",
    ];
    const places = order.map((words) => text.indexOf(words));
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  // The exact moment is there for software, and for anyone who wants it.
  test("keeps the exact time of each entry in the markup", () => {
    mock.answers["automationAdmin:timeline"] = [line()];
    expect(render(<LoanPage />).html).toMatch(
      /<time[^>]*datetime="2026-12-10T11:58:00\.000Z"[^>]*>2 minutes ago<\/time>/i,
    );
  });

  // The date is the day in UTC, which in Pakistan time (UTC+5) is not yet the day on the wall.
  test("writes an entry from over a month ago as its date in UTC", () => {
    mock.answers["automationAdmin:timeline"] = [
      line({
        at: Date.UTC(2026, 10, 1, 23, 30),
        text: "Request email sent to Ada",
      }),
    ];
    const { text } = render(<LoanPage />);
    expect(text).toContain("Request email sent to Ada 1 Nov 2026");
  });

  // The icon is only for the eyes. What it stands for is written out for a screen reader, in front
  // of the entry, so no icon is left without a name.
  test("says in words what each entry's icon stands for, and hides the icons", () => {
    mock.answers["automationAdmin:timeline"] = [
      line({ key: "a", tone: "done", text: "Return receipt sent to Bob" }),
      line({ key: "b", tone: "waiting", text: "Approval email to Bob queued" }),
      line({
        key: "c",
        tone: "problem",
        text: "Request email to Ada couldn't be sent",
      }),
      line({
        key: "d",
        tone: "muted",
        text: "Not emailed: no address on file",
      }),
    ];
    const { html, text } = render(<LoanPage />);
    expect(text).toContain("Done: Return receipt sent to Bob");
    expect(text).toContain("Waiting: Approval email to Bob queued");
    expect(text).toContain("Problem: Request email to Ada couldn't be sent");
    expect(text).toContain("Not sent: Not emailed: no address on file");
    const icons = html.match(/<svg[^>]*>/g) ?? [];
    expect(icons.length).toBeGreaterThanOrEqual(4);
    for (const icon of icons) expect(icon).toContain('aria-hidden="true"');
  });

  test("lists the entries as a list", () => {
    mock.answers["automationAdmin:timeline"] = [line()];
    const { html } = render(<LoanPage />);
    expect(html).toMatch(/<ul role="list"[^>]*><li[ >]/);
    expect(html).toMatch(/<h2[^>]*>Automation activity<\/h2>/);
  });

  test("says so when nothing has been sent", () => {
    mock.answers["automationAdmin:timeline"] = [];
    const { html, text } = render(<LoanPage />);
    expect(text).toContain("Automation activity");
    expect(text).toContain("Nothing sent yet.");
    expect(html).not.toContain("<li");
  });

  test("is a skeleton until the entries arrive", () => {
    const { html, text } = render(<LoanPage />);
    expect(text).toContain("Automation activity");
    expect(text).toContain("Loading automation activity");
    expect(html).toContain('aria-busy="true"');
    expect(text).not.toContain("Nothing sent yet.");
  });

  // The page has its own answer for a loan that is not there. The server answers null for one the
  // person may not see, and there is nothing to add to that.
  test("shows nothing at all when the server has none to show", () => {
    mock.answers["automationAdmin:timeline"] = null;
    const { html, text } = render(<LoanPage />);
    expect(text).toContain("Cordless drill");
    expect(text).not.toContain("Automation activity");
    expect(text).not.toContain("Nothing sent yet.");
    expect(text).not.toContain("Loading automation activity");
    expect(html).not.toContain("<li");
  });

  // Entries that cannot be loaded must not take the buttons on this page with them.
  test("keeps the rest of the page when the entries cannot be loaded", () => {
    mock.answers["loans:get"] = aLoan({ ...OWNER, status: "requested" });
    mock.answers["automationAdmin:timeline"] = new Error("Server Error");
    const { html, text } = render(<LoanPage />);
    expect(text).toContain("Cordless drill");
    expect(text).toContain("Approve");
    expect(text).toContain("Automation activity");
    expect(text).toContain(
      "Couldn't load this right now. Try reloading the page.",
    );
    expect(text).not.toContain("Server Error");
    expect(text).not.toContain("Nothing sent yet.");
    expect(html).not.toContain("<li");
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

  test("offers the five tabs, and opens on the listings", () => {
    const { html, text } = render(<AdminPage />);
    expect(tabs(html)).toEqual([
      { name: "Listings", selected: true },
      { name: "Loans", selected: false },
      { name: "Users", selected: false },
      { name: "Audit log", selected: false },
      { name: "Automation", selected: false },
    ]);
    expect(text).toContain("Admin");
    expect(text).not.toContain("Page not found");
  });

  test("says in its intro that the automation can be watched here", () => {
    expect(render(<AdminPage />).text).toContain(
      "Take listings down, look over every loan, mark Trusted Lenders, read the audit log and keep an eye on the email automation.",
    );
  });

  // The five tabs need about 340 px, and a phone has about 328 px of the page to give them. In a strip
  // of their own they scroll sideways when they do not fit, instead of running off the edge of the page.
  test("keeps the tabs in a strip that scrolls sideways where the screen is too narrow for them", () => {
    const { html } = render(<AdminPage />);
    expect(html).toMatch(
      /<div class="[^"]*\bmax-w-full\b[^"]*\boverflow-x-auto\b[^"]*"><div[^>]*role="tablist"/,
    );
  });

  // Setting overflow-x makes overflow-y scroll as well, and a tab's underline sticks out 1-2 px:
  // without this the strip showed a tiny vertical scrollbar next to the tabs (seen in the browser).
  test("keeps the tabs strip from showing a vertical scrollbar", () => {
    const { html } = render(<AdminPage />);
    expect(html).toMatch(
      /<div class="[^"]*\boverflow-x-auto\b[^"]*\boverflow-y-hidden\b[^"]*"><div[^>]*role="tablist"/,
    );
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

describe("the automation tab", () => {
  const health = (changes: Partial<Health> = {}): Health => ({
    configured: true,
    paused: false,
    emailsToday: 12,
    emailCap: 80,
    counts: { pending: 1, delivered: 40, failed: 0, paused: 0, skipped: 3 },
    awaitingReport: 0,
    failed: [],
    errors: [],
    lastReminderAt: NOW - 3 * HOUR,
    ...changes,
  });

  const failedEmail = (changes: Partial<FailedEmail> = {}): FailedEmail => ({
    outboxId: "o1" as Id<"outbox">,
    at: NOW - 5 * MINUTE,
    label: "Approval email",
    toolName: "Cordless drill",
    attempts: 5,
    lastError: "HTTP 503",
    ...changes,
  });

  const workflowError = (
    changes: Partial<WorkflowError> = {},
  ): WorkflowError => ({
    id: "f1" as Id<"automationFailures">,
    at: NOW - 2 * HOUR,
    workflow: "Send loan email",
    node: "Resend",
    message: "Invalid API key",
    ...changes,
  });

  // The rows of each table in some markup, in order, as the words in each cell.
  const tables = (html: string) =>
    html
      .split("<table")
      .slice(1)
      .map((table) =>
        [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(([, row]) =>
          [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map(
            ([, cell]) =>
              cell
                .replace(/<[^>]*>/g, " ")
                .replace(/\s+/g, " ")
                .trim(),
          ),
        ),
      );

  // The words on each button in some markup.
  const buttonLabels = (html: string) =>
    [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map(([, inner]) =>
      inner.replace(/<[^>]*>/g, "").trim(),
    );

  const PAUSED =
    "Automation paused Notifications are held and go out when they're switched back on.";
  const NOT_SET_UP =
    "Automation isn't set up here yet. Notifications wait until it is.";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  test("is a skeleton until the health arrives", () => {
    const { html, text } = render(<AutomationHealth />);
    expect(text).toContain("Loading automation status");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("<table");
    expect(text).not.toContain("No failed notifications.");
    expect(text).not.toContain("Run overdue reminders now");
    expect(asked("automationAdmin:health")).toEqual([undefined]);
  });

  describe("the notices", () => {
    test("say nothing when the automation is on and running", () => {
      mock.answers["automationAdmin:health"] = health();
      const { text } = render(<AutomationHealth />);
      expect(text).not.toContain("Automation paused");
      expect(text).not.toContain("isn't set up");
    });

    test("say the automation is paused, and what that means for the notifications", () => {
      mock.answers["automationAdmin:health"] = health({ paused: true });
      const { text } = render(<AutomationHealth />);
      expect(text).toContain(PAUSED);
      expect(text).not.toContain("isn't set up");
    });

    test("say the automation is not set up here, and that notifications wait", () => {
      mock.answers["automationAdmin:health"] = health({ configured: false });
      const { text } = render(<AutomationHealth />);
      expect(text).toContain(NOT_SET_UP);
      expect(text).not.toContain("Automation paused");
    });

    // Paused is a decision someone made, and the other is how the app is set up here, so paused is
    // the first of the two.
    test("show both when both hold, paused first", () => {
      mock.answers["automationAdmin:health"] = health({
        paused: true,
        configured: false,
      });
      const { text } = render(<AutomationHealth />);
      expect(text).toContain(PAUSED);
      expect(text).toContain(NOT_SET_UP);
      expect(text.indexOf(PAUSED)).toBeLessThan(text.indexOf(NOT_SET_UP));
    });

    // A screen reader hears a notice that turns up while the tab is open, but only if the region
    // it turns up in was already on the page: so it is there from the first moment, while the tab
    // is still loading, and the notices are put into it.
    test("are put into a polite live region that is there before they are", () => {
      const loading = render(<AutomationHealth />).html;
      expect(loading).toContain('aria-live="polite"');

      mock.answers["automationAdmin:health"] = health({
        paused: true,
        configured: false,
      });
      const { html } = render(<AutomationHealth />);
      const region = html.indexOf('aria-live="polite"');
      expect(region).toBeGreaterThan(-1);
      expect(html.indexOf("Automation paused")).toBeGreaterThan(region);
      expect(html.indexOf("set up here yet")).toBeGreaterThan(region);
      // And they are above everything else the tab shows.
      expect(html.indexOf("<dl")).toBeGreaterThan(
        html.indexOf("set up here yet"),
      );
    });

    // Styled as information, not as an error: nothing is broken, and nothing here is an alert.
    test("are calm: not alerts", () => {
      mock.answers["automationAdmin:health"] = health({
        paused: true,
        configured: false,
      });
      const { html } = render(<AutomationHealth />);
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain("text-destructive");
    });

    // n8n takes an email and reports later how it went. One that has had no word back for a quarter of
    // an hour is one n8n may have lost, which nothing else on this tab would show.
    const MINUTES = AWAITING_REPORT_MS / MINUTE;

    test.each([
      {
        count: 1,
        line: `1 email handed to n8n more than ${MINUTES} minutes ago still has no confirmation. Check n8n's executions.`,
      },
      {
        count: 2,
        line: `2 emails handed to n8n more than ${MINUTES} minutes ago still have no confirmation. Check n8n's executions.`,
      },
      {
        count: 40,
        line: `40 emails handed to n8n more than ${MINUTES} minutes ago still have no confirmation. Check n8n's executions.`,
      },
    ])("say so when $count handed to n8n have no confirmation", ({ count, line }) => {
      mock.answers["automationAdmin:health"] = health({ awaitingReport: count });
      const { html, text } = render(<AutomationHealth />);
      expect(text).toContain(line);
      // Put into the live region with the other notices, above the numbers, and calm like them.
      expect(html.indexOf("no confirmation")).toBeGreaterThan(html.indexOf('aria-live="polite"'));
      expect(html.indexOf("<dl")).toBeGreaterThan(html.indexOf("no confirmation"));
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain("text-destructive");
    });

    test("say nothing of it when no email is waiting for a confirmation", () => {
      mock.answers["automationAdmin:health"] = health({ awaitingReport: 0 });
      expect(render(<AutomationHealth />).text).not.toContain("no confirmation");
    });

    // The number of minutes in the line is the server's own limit, not a copy of it.
    test("say the quarter of an hour the server waits", () => {
      expect(MINUTES).toBe(15);
    });

    test("come after the notices for a pause and for a setup that is missing", () => {
      mock.answers["automationAdmin:health"] = health({
        paused: true,
        configured: false,
        awaitingReport: 3,
      });
      const { text } = render(<AutomationHealth />);
      expect(text.indexOf(PAUSED)).toBeLessThan(text.indexOf(NOT_SET_UP));
      expect(text.indexOf(NOT_SET_UP)).toBeLessThan(text.indexOf("no confirmation"));
    });
  });

  describe("the counts", () => {
    test("show the five states an email can be in, each with its count", () => {
      mock.answers["automationAdmin:health"] = health({
        counts: {
          pending: 4,
          delivered: 120,
          failed: 2,
          paused: 7,
          skipped: 15,
        },
      });
      const { html, text } = render(<AutomationHealth />);
      expect(text).toContain(
        "Pending 4 Handed to n8n 120 Failed 2 Paused 7 Skipped 15",
      );
      expect(html.match(/<dt[ >]/g)).toHaveLength(5);
      expect(html.match(/<dd[ >]/g)).toHaveLength(5);
    });

    // The tile counts the emails that were handed to n8n, whatever became of them after that: n8n can
    // still fail to send one. "Delivered" would read as the email reaching the person.
    test("call the delivered count what it is: the emails handed to n8n", () => {
      mock.answers["automationAdmin:health"] = health();
      const { text } = render(<AutomationHealth />);
      expect(text).toContain("Handed to n8n 40");
      expect(text).not.toContain("Delivered");
    });

    test("show zero as a count", () => {
      mock.answers["automationAdmin:health"] = health({
        counts: { pending: 0, delivered: 0, failed: 0, paused: 0, skipped: 0 },
      });
      expect(render(<AutomationHealth />).text).toContain(
        "Pending 0 Handed to n8n 0 Failed 0 Paused 0 Skipped 0",
      );
    });

    // The tile counts the emails that failed every try. The list below also holds the emails the
    // daily limit turned away and the ones n8n could not send, so the two are different numbers.
    // Each is shown as it is, and neither is added to the other or set against it.
    test("are not mixed with the length of the list of failed emails", () => {
      mock.answers["automationAdmin:health"] = health({
        counts: { pending: 0, delivered: 9, failed: 2, paused: 0, skipped: 3 },
        failed: ["o1", "o2", "o3", "o4", "o5"].map((id) =>
          failedEmail({ outboxId: id as Id<"outbox"> }),
        ),
      });
      const { html, text } = render(<AutomationHealth />);
      expect(text).toContain(
        "Pending 0 Handed to n8n 9 Failed 2 Paused 0 Skipped 3",
      );
      // The header and the five emails.
      expect(tables(html)[0]).toHaveLength(6);
      // The heading of the list carries no count.
      expect(headings(html)).toEqual([
        "Failed notifications",
        "Recent automation errors",
      ]);
    });
  });

  describe("the day's emails and the last reminder email", () => {
    test("say how many emails went out today, out of how many are allowed", () => {
      mock.answers["automationAdmin:health"] = health({
        emailsToday: 12,
        emailCap: 80,
      });
      expect(render(<AutomationHealth />).text).toContain(
        "Emails today 12 of 80",
      );
    });

    test("show the cap the server gives, whatever it is", () => {
      mock.answers["automationAdmin:health"] = health({
        emailsToday: 0,
        emailCap: 50,
      });
      expect(render(<AutomationHealth />).text).toContain(
        "Emails today 0 of 50",
      );
    });

    // What is shown is the last reminder email on record, not the last run of the schedule: a day with
    // nothing overdue sends none, and "last run: never" would read as the schedule not running.
    test("say how long ago the last reminder email was recorded", () => {
      mock.answers["automationAdmin:health"] = health({
        lastReminderAt: NOW - 3 * HOUR,
      });
      const hours = render(<AutomationHealth />);
      expect(hours.text).toContain("Last reminder email 3 hours ago");
      expect(hours.html).toMatch(
        /Last reminder email[\s\S]*?<time[^>]*datetime="2026-12-10T09:00:00\.000Z"[^>]*>3 hours ago<\/time>/i,
      );
      mock.answers["automationAdmin:health"] = health({
        lastReminderAt: NOW - 20_000,
      });
      expect(render(<AutomationHealth />).text).toContain(
        "Last reminder email just now",
      );
    });

    test("say none yet when no reminder email has been recorded", () => {
      mock.answers["automationAdmin:health"] = health({ lastReminderAt: null });
      const { html, text } = render(<AutomationHealth />);
      expect(text).toContain("Last reminder email none yet");
      // There is no moment to put in the markup.
      expect(html).not.toMatch(/Last reminder email[\s\S]*?<time/i);
    });

    test("no longer talk of a run of the reminders", () => {
      for (const lastReminderAt of [null, NOW - 3 * HOUR]) {
        mock.answers["automationAdmin:health"] = health({ lastReminderAt });
        expect(render(<AutomationHealth />).text).not.toContain("Last reminder run");
      }
    });
  });

  describe("the run button", () => {
    test("offers to run the overdue reminders now", () => {
      mock.answers["automationAdmin:health"] = health();
      expect(buttonLabels(render(<AutomationHealth />).html)).toEqual([
        "Run overdue reminders now",
      ]);
    });

    // The opening tag of the run button in some markup.
    const runButton = (html: string) =>
      /<button([^>]*)>\s*Run overdue reminders now/.exec(html)?.[1] ?? "";

    // Paused: the run is still the admin's to ask for, and the server says how it went.
    test("is on while the automation is paused", () => {
      mock.answers["automationAdmin:health"] = health({ paused: true });
      const { html } = render(<AutomationHealth />);
      expect(buttonLabels(html)).toEqual(["Run overdue reminders now"]);
      expect(runButton(html)).not.toContain('disabled=""');
    });

    // Not set up: nothing can be sent, so a press could only file a failed run called "Run reminders
    // now" under the automation errors. The notice above the tab says why it is off.
    test("is off while the automation is not set up, with its words still on it", () => {
      mock.answers["automationAdmin:health"] = health({ configured: false });
      const { html, text } = render(<AutomationHealth />);
      expect(buttonLabels(html)).toEqual(["Run overdue reminders now"]);
      expect(runButton(html)).toContain('disabled=""');
      expect(text).toContain(NOT_SET_UP);
    });

    test("is off when it is not set up and paused too, and on once it is set up", () => {
      mock.answers["automationAdmin:health"] = health({
        paused: true,
        configured: false,
      });
      expect(runButton(render(<AutomationHealth />).html)).toContain('disabled=""');
      mock.answers["automationAdmin:health"] = health({ paused: true });
      expect(runButton(render(<AutomationHealth />).html)).not.toContain('disabled=""');
    });
  });

  describe("the failed notifications", () => {
    test("list each one with when, which email, for what, how many tries and why", () => {
      mock.answers["automationAdmin:health"] = health({
        failed: [
          failedEmail(),
          failedEmail({
            outboxId: "o2" as Id<"outbox">,
            at: NOW - 3 * HOUR,
            label: "Return receipt",
            toolName: "Ladder",
            attempts: 1,
            lastError: "Invalid API key",
          }),
          failedEmail({
            outboxId: "o3" as Id<"outbox">,
            at: NOW - 30 * HOUR,
            label: "Request email",
            toolName: "Removed listing",
            attempts: 0,
            lastError: "daily limit reached",
          }),
        ],
      });
      const [failed] = tables(render(<AutomationHealth />).html);
      expect(failed).toEqual([
        ["When", "Email", "Tool", "Tries", "Problem", "Actions"],
        [
          "5 minutes ago",
          "Approval email",
          "Cordless drill",
          "5",
          "HTTP 503",
          "Retry",
        ],
        [
          "3 hours ago",
          "Return receipt",
          "Ladder",
          "1",
          "Invalid API key",
          "Retry",
        ],
        [
          "yesterday",
          "Request email",
          "Removed listing",
          "0",
          "daily limit reached",
          "Retry",
        ],
      ]);
    });

    test("keep the order the server gave, newest first", () => {
      mock.answers["automationAdmin:health"] = health({
        failed: [
          failedEmail({
            outboxId: "o1" as Id<"outbox">,
            toolName: "Newer",
            at: NOW - MINUTE,
          }),
          failedEmail({
            outboxId: "o2" as Id<"outbox">,
            toolName: "Older",
            at: NOW - DAY,
          }),
        ],
      });
      const { text } = render(<AutomationHealth />);
      expect(text.indexOf("Newer")).toBeGreaterThan(-1);
      expect(text.indexOf("Newer")).toBeLessThan(text.indexOf("Older"));
    });

    test("give each Retry button a name that says which email it sends again", () => {
      mock.answers["automationAdmin:health"] = health({
        failed: [
          failedEmail(),
          failedEmail({
            outboxId: "o2" as Id<"outbox">,
            label: "Return receipt",
            toolName: "Ladder",
          }),
        ],
      });
      const { html } = render(<AutomationHealth />);
      expect(html).toContain(
        'aria-label="Retry Approval email for Cordless drill"',
      );
      expect(html).toContain('aria-label="Retry Return receipt for Ladder"');
      // The words on the buttons themselves are the short ones.
      expect(buttonLabels(html)).toEqual([
        "Run overdue reminders now",
        "Retry",
        "Retry",
      ]);
    });

    // A row leaves the list once its email is queued again, and the button that had the keyboard
    // goes with it. The heading of the list can be given focus then, but only if it can take it
    // (a tabindex of -1) without being a stop of its own on the way through the page.
    test("have a heading that can be given focus, though not by tabbing", () => {
      for (const failed of [[failedEmail()], []]) {
        mock.answers["automationAdmin:health"] = health({ failed });
        const { html } = render(<AutomationHealth />);
        expect(html).toMatch(/<h2[^>]*id="automation-failed"[^>]*tabindex="-1"/);
        // The other heading is nowhere that focus is sent.
        expect(html).not.toMatch(/<h2[^>]*id="automation-errors"[^>]*tabindex/);
      }
    });

    test("have the exact moment of each failure in the markup", () => {
      mock.answers["automationAdmin:health"] = health({
        failed: [failedEmail()],
      });
      expect(render(<AutomationHealth />).html).toMatch(
        /<time[^>]*datetime="2026-12-10T11:55:00\.000Z"[^>]*>5 minutes ago<\/time>/i,
      );
    });

    // n8n's own message can be up to 500 characters. All of it is shown, and it wraps.
    test("show a long problem in full", () => {
      const long = `Bad request: ${"x".repeat(487)}`;
      expect(long).toHaveLength(500);
      mock.answers["automationAdmin:health"] = health({
        failed: [failedEmail({ lastError: long })],
      });
      const { html, text } = render(<AutomationHealth />);
      expect(text).toContain(long);
      expect(html).toMatch(/<td[^>]*wrap-anywhere[^>]*>Bad request/);
    });

    test("show a problem as the words it holds, never as markup", () => {
      mock.answers["automationAdmin:health"] = health({
        failed: [failedEmail({ lastError: "<img src=x onerror=alert(1)>" })],
      });
      const { html } = render(<AutomationHealth />);
      expect(html).not.toContain("<img");
      expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    });

    test("say so when there are none", () => {
      mock.answers["automationAdmin:health"] = health({ failed: [] });
      const { html, text } = render(<AutomationHealth />);
      expect(text).toContain("Failed notifications");
      expect(text).toContain("No failed notifications.");
      expect(buttonLabels(html)).toEqual(["Run overdue reminders now"]);
    });
  });

  describe("the recent automation errors", () => {
    test("list each one with its workflow, node, message and when", () => {
      mock.answers["automationAdmin:health"] = health({
        errors: [
          workflowError(),
          workflowError({
            id: "f2" as Id<"automationFailures">,
            at: NOW - 2 * DAY,
            workflow: "Run reminders now",
            node: undefined,
            message: "timeout",
          }),
        ],
      });
      const { text, html } = render(<AutomationHealth />);
      expect(text).toContain("Recent automation errors");
      const errors = tables(html)[0];
      expect(errors[0]).toEqual(["Workflow", "Node", "Message", "When"]);
      expect(errors[1]).toEqual([
        "Send loan email",
        "Resend",
        "Invalid API key",
        "2 hours ago",
      ]);
      // No node is a dash for the eyes, and these words for a screen reader.
      expect(errors[2][0]).toBe("Run reminders now");
      expect(errors[2][1]).toContain("No node");
      expect(errors[2].slice(2)).toEqual(["timeout", "2 days ago"]);
    });

    test("say so when there are none", () => {
      mock.answers["automationAdmin:health"] = health({ errors: [] });
      const { html, text } = render(<AutomationHealth />);
      expect(text).toContain("Recent automation errors");
      expect(text).toContain("No errors reported.");
      expect(html).not.toContain("<table");
    });

    test("sit under the failed notifications, each under its own heading", () => {
      mock.answers["automationAdmin:health"] = health({
        failed: [failedEmail()],
        errors: [workflowError()],
      });
      const { html } = render(<AutomationHealth />);
      expect(headings(html)).toEqual([
        "Failed notifications",
        "Recent automation errors",
      ]);
      expect(tables(html)).toHaveLength(2);
    });
  });

  // The ids are what the buttons send and what React keeps its rows by. They are never printed.
  test("prints no id and no address", () => {
    mock.answers["automationAdmin:health"] = health({
      failed: [failedEmail({ outboxId: "o57rawoutbox0id" as Id<"outbox"> })],
      errors: [
        workflowError({ id: "f57rawfailure0id" as Id<"automationFailures"> }),
      ],
    });
    const { html } = render(<AutomationHealth />);
    expect(html).not.toContain("o57raw");
    expect(html).not.toContain("f57raw");
    expect(html).not.toContain("@");
  });
});
