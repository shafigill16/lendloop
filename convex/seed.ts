import { internalMutation, type MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { Category, Condition, LoanEventType } from "./lib/constants";
import { addDays, todayUtc } from "./lib/dates";
import { recipientRole } from "./lib/events";
import { notificationKey } from "./lib/notify";

// Demo data for a live deployment, made from the command line and never from the browser, so every
// function here is internal:
//   npx convex run seed:demo --prod
//   npx convex run seed:clear --prod
//
// The data is five neighbours (first names only, with addresses at example.com, which is reserved
// for examples and which the app never emails), eight listings across the categories, and five loans
// that between them are in every state an admin has a screen for. Nothing is sent: the notification
// that each loan would have queued is written as already skipped, "a demo account", so no run of the
// outbox ever tries one. No new table is used.

// What marks a user as one of these. A real sign-in's token starts with the address of its issuer, so
// it can never begin with this. It is the one test of "a seed row" here: the address is not, because
// real accounts can use example.com too.
const SEED_PREFIX = "seed|";
const seedToken = (key: string) => `${SEED_PREFIX}${key}`;

type SeedUser = { key: string; firstName: string; trustedLender?: boolean };

const USERS: readonly SeedUser[] = [
  { key: "maya", firstName: "Maya" },
  { key: "tomas", firstName: "Tomas" },
  { key: "priya", firstName: "Priya", trustedLender: true },
  { key: "jonas", firstName: "Jonas" },
  { key: "amara", firstName: "Amara" },
];

type SeedTool = {
  owner: string;
  name: string;
  category: Category;
  condition: Condition;
  description: string;
};

// Every category is here at least once.
const TOOLS: readonly SeedTool[] = [
  {
    owner: "maya",
    name: "Cordless drill",
    category: "power-tools",
    condition: "good",
    description:
      "18V drill with two batteries and a charger. Please bring it back charged.",
  },
  {
    owner: "maya",
    name: "Hedge trimmer",
    category: "garden",
    condition: "good",
    description: "Electric, 55 cm blade. Comes with a blade cover.",
  },
  {
    owner: "tomas",
    name: "Screwdriver and hammer set",
    category: "hand-tools",
    condition: "good",
    description:
      "Claw hammer and twelve screwdrivers in a small roll. Handy for flat-pack furniture.",
  },
  {
    owner: "tomas",
    name: "Four-person tent",
    category: "camping",
    condition: "fair",
    description:
      "Two-room tent with a groundsheet and pegs. One small patch on the roof, dry in the rain.",
  },
  {
    owner: "priya",
    name: "Stand mixer",
    category: "kitchen",
    condition: "good",
    description:
      "Five-litre bowl with whisk, beater and dough hook. Wash it before returning.",
  },
  {
    owner: "priya",
    name: "Steam cleaner",
    category: "cleaning",
    condition: "new",
    description:
      "Handheld, with a floor head and a hose. Good for tiles, grout and ovens.",
  },
  {
    owner: "jonas",
    name: "Extension ladder",
    category: "other",
    condition: "fair",
    description:
      "Three-metre aluminium ladder that extends to five. Needs a second person to carry.",
  },
  {
    owner: "amara",
    name: "Wheelbarrow",
    category: "garden",
    condition: "worn",
    description: "Heavy-duty, 100 litres. The tyre is a little soft, so pump it up first.",
  },
];

// How far, in days from today, a loan starts and ends.
type SeedLoan = {
  tool: string;
  borrower: string;
  status: Doc<"loans">["status"];
  startOffset: number;
  endOffset: number;
};

const LOANS: readonly SeedLoan[] = [
  // Waiting for the owner's answer, for days that have not come.
  {
    tool: "Stand mixer",
    borrower: "jonas",
    status: "requested",
    startOffset: 5,
    endOffset: 8,
  },
  // Approved, picked up two days ago and due back in three.
  {
    tool: "Four-person tent",
    borrower: "amara",
    status: "approved",
    startOffset: -2,
    endOffset: 3,
  },
  // Approved and not back: its last day was three days ago, so it is the loan the overdue screens
  // and the reminders are about.
  {
    tool: "Cordless drill",
    borrower: "tomas",
    status: "approved",
    startOffset: -9,
    endOffset: -3,
  },
  // Done: borrowed, given back and receipted.
  {
    tool: "Extension ladder",
    borrower: "maya",
    status: "returned",
    startOffset: -20,
    endOffset: -15,
  },
  // The owner said no.
  {
    tool: "Steam cleaner",
    borrower: "amara",
    status: "declined",
    startOffset: 10,
    endOffset: 12,
  },
];

// The emails a loan would have queued by the time it got to its status, in the order they happened.
// "requested" and the owner's decision are all there is before it, and a return adds its receipt.
function eventsFor(status: Doc<"loans">["status"]): LoanEventType[] {
  switch (status) {
    case "requested":
      return ["requested"];
    case "approved":
      return ["requested", "approved"];
    case "declined":
      return ["requested", "declined"];
    case "returned":
      return ["requested", "approved", "returned"];
    case "cancelled":
      return ["requested", "cancelled"];
  }
}

async function findSeedUsers(ctx: MutationCtx): Promise<Doc<"users">[]> {
  // "|" sorts just below "}", so this range is every token that starts with the prefix.
  return await ctx.db
    .query("users")
    .withIndex("by_token", (q) =>
      q.gte("tokenIdentifier", SEED_PREFIX).lt("tokenIdentifier", "seed}"),
    )
    .collect();
}

// The seed neighbours, made when missing. The same neighbour is found again by its token.
async function ensureUsers(
  ctx: MutationCtx,
): Promise<Map<string, Id<"users">>> {
  const ids = new Map<string, Id<"users">>();
  for (const user of USERS) {
    const token = seedToken(user.key);
    const existing = await ctx.db
      .query("users")
      .withIndex("by_token", (q) => q.eq("tokenIdentifier", token))
      .unique();
    ids.set(
      user.key,
      existing?._id ??
        (await ctx.db.insert("users", {
          tokenIdentifier: token,
          // A first name and nothing more: nobody here has a surname to show an admin either.
          name: user.firstName,
          firstName: user.firstName,
          email: `${user.key}@example.com`,
          role: "user",
          trustedLender: user.trustedLender ?? false,
        })),
    );
  }
  return ids;
}

// The listings, made when missing, found by owner and name. A listing that exists is left as it is,
// removed or not, so running the seed again never brings back one an admin took down.
async function ensureTools(
  ctx: MutationCtx,
  users: Map<string, Id<"users">>,
): Promise<{ byName: Map<string, Doc<"tools">>; created: number }> {
  const byName = new Map<string, Doc<"tools">>();
  let created = 0;
  for (const tool of TOOLS) {
    const ownerId = users.get(tool.owner)!;
    const mine = await ctx.db
      .query("tools")
      .withIndex("by_owner", (q) => q.eq("ownerId", ownerId))
      .collect();
    let row = mine.find((existing) => existing.name === tool.name);
    if (row === undefined) {
      const id = await ctx.db.insert("tools", {
        ownerId,
        name: tool.name,
        category: tool.category,
        condition: tool.condition,
        description: tool.description,
      });
      row = (await ctx.db.get(id))!;
      created += 1;
    }
    byName.set(tool.name, row);
  }
  return { byName, created };
}

// The loans, made when missing, found by listing and borrower. A loan that exists has its days moved
// to match today, as long as it is still in the status it was seeded in, so running the seed again
// on a later day keeps the overdue loan three days overdue. One that has since moved on (an admin
// returned it, say) is left alone.
async function ensureLoans(
  ctx: MutationCtx,
  users: Map<string, Id<"users">>,
  tools: Map<string, Doc<"tools">>,
  today: string,
): Promise<number> {
  let created = 0;
  for (const spec of LOANS) {
    const tool = tools.get(spec.tool)!;
    const borrowerId = users.get(spec.borrower)!;
    const startDate = addDays(today, spec.startOffset);
    const endDate = addDays(today, spec.endOffset);

    const existing = (
      await ctx.db
        .query("loans")
        .withIndex("by_borrower", (q) => q.eq("borrowerId", borrowerId))
        .collect()
    ).find((loan) => loan.toolId === tool._id);
    if (existing !== undefined) {
      if (
        existing.status === spec.status &&
        (existing.startDate !== startDate || existing.endDate !== endDate)
      ) {
        await ctx.db.patch(existing._id, { startDate, endDate });
      }
      continue;
    }

    // The same fields the real mutations set, at the same moments: an answer is stamped when it is
    // given, and a return when the tool is back.
    const now = Date.now();
    const loanId = await ctx.db.insert("loans", {
      toolId: tool._id,
      ownerId: tool.ownerId,
      borrowerId,
      startDate,
      endDate,
      status: spec.status,
      ...(spec.status !== "requested" ? { decidedAt: now } : {}),
      ...(spec.status === "returned" ? { returnedAt: now } : {}),
    });
    // What it would have emailed, already skipped: these people are demo accounts, and the timeline
    // of the loan says so.
    for (const type of eventsFor(spec.status)) {
      await ctx.db.insert("outbox", {
        eventId: crypto.randomUUID(),
        type,
        loanId,
        toolId: tool._id,
        // Who is told is the rule the app itself uses (recipientRole, a pure function: importing it
        // queues nothing), so the demo cannot drift from it.
        recipientId: recipientRole(type) === "owner" ? tool.ownerId : borrowerId,
        status: "skipped",
        skipReason: "seed_user",
        attempts: 0,
      });
    }
    created += 1;
  }
  return created;
}

// Adds the demo data. Running it again changes nothing but the days of the loans, which are moved to
// today. It returns how many listings and loans this run made (so a second run shows 0 and 0).
export const demo = internalMutation({
  args: {},
  handler: async (ctx) => {
    const today = todayUtc(Date.now());
    const users = await ensureUsers(ctx);
    const { byName, created: toolsCreated } = await ensureTools(ctx, users);
    const loansCreated = await ensureLoans(ctx, users, byName, today);
    return { created: { tools: toolsCreated, loans: loansCreated } };
  },
});

// Removes every row that belongs to a seed neighbour: the neighbours, their listings, every loan on
// those listings or with one of them as the borrower, the emails queued for them, and what the
// automation reported about those. A real user's account and listings are not touched. A real
// user's loan of a seed listing goes with the listing, which would otherwise be left pointing at
// nothing. The audit log is kept: it is a record of what admins did, and stays true when the demo is
// gone.
export const clear = internalMutation({
  args: {},
  handler: async (ctx) => {
    const users = await findSeedUsers(ctx);
    const seedIds = new Set<Id<"users">>(users.map((user) => user._id));

    const tools = new Map<Id<"tools">, Doc<"tools">>();
    const loans = new Map<Id<"loans">, Doc<"loans">>();
    for (const user of users) {
      for (const tool of await ctx.db
        .query("tools")
        .withIndex("by_owner", (q) => q.eq("ownerId", user._id))
        .collect()) {
        tools.set(tool._id, tool);
      }
      for (const loan of await ctx.db
        .query("loans")
        .withIndex("by_owner", (q) => q.eq("ownerId", user._id))
        .collect()) {
        loans.set(loan._id, loan);
      }
      for (const loan of await ctx.db
        .query("loans")
        .withIndex("by_borrower", (q) => q.eq("borrowerId", user._id))
        .collect()) {
        loans.set(loan._id, loan);
      }
    }

    // The emails: those of each loan, and the ones with no loan (a takedown notice) that were for a
    // seed owner. A real user's email about someone else's loan is not here, since it is on a loan
    // that has no seed user on it.
    const outbox = new Map<Id<"outbox">, Doc<"outbox">>();
    for (const loan of loans.values()) {
      for (const row of await ctx.db
        .query("outbox")
        .withIndex("by_loan", (q) => q.eq("loanId", loan._id))
        .collect()) {
        outbox.set(row._id, row);
      }
    }
    // This reads the whole outbox table (no index finds a loanless notice by recipient), which is
    // fine at demo scale. If the outbox grew past Convex's per-mutation read limit, this scan is
    // what would fail first: run clear on a small deployment, or add an index by recipient.
    for (const row of await ctx.db.query("outbox").collect()) {
      if (
        row.loanId === undefined &&
        (seedIds.has(row.recipientId) ||
          (row.toolId !== undefined && tools.has(row.toolId)))
      ) {
        outbox.set(row._id, row);
      }
    }

    // What the automation reported: by loan, and by event for the rows that have no loan.
    const events = new Map<Id<"automationEvents">, Doc<"automationEvents">>();
    for (const loan of loans.values()) {
      for (const record of await ctx.db
        .query("automationEvents")
        .withIndex("by_loan", (q) => q.eq("loanId", loan._id))
        .collect()) {
        events.set(record._id, record);
      }
    }
    for (const row of outbox.values()) {
      for (const record of await ctx.db
        .query("automationEvents")
        .withIndex("by_key", (q) => q.eq("key", notificationKey(row.eventId)))
        .collect()) {
        events.set(record._id, record);
      }
    }

    for (const id of events.keys()) await ctx.db.delete(id);
    for (const id of outbox.keys()) await ctx.db.delete(id);
    for (const id of loans.keys()) await ctx.db.delete(id);
    for (const id of tools.keys()) await ctx.db.delete(id);
    for (const user of users) await ctx.db.delete(user._id);

    return {
      users: users.length,
      tools: tools.size,
      loans: loans.size,
      outbox: outbox.size,
      events: events.size,
    };
  },
});
