import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { computeAvailability, type Availability } from "./lib/availability";
import {
  CATEGORIES,
  CONDITIONS,
  LIMITS,
  type Category,
  type Condition,
} from "./lib/constants";
import { todayUtc } from "./lib/dates";
import { fail } from "./lib/errors";
import { emitLoanEvent } from "./lib/events";
import { userMutation, userQuery } from "./lib/functions";
import { enforceLimit } from "./lib/limits";
import { vCategory } from "./lib/validators";

// What a signed-in member sees of a listing. About the lender it holds the first name and the
// Trusted Lender badge, and nothing else: no email, no surname, no id.
export type ToolSummary = {
  _id: Id<"tools">;
  name: string;
  category: Category;
  condition: Condition;
  description: string;
  ownerFirstName: string;
  ownerTrusted: boolean;
  availability: Availability;
  isMine: boolean;
};

// Whether the listing is still up. Exported so loans.ts reads "removed" the same way.
export const isLive = (tool: Doc<"tools">) => tool.removedAt === undefined;

// The tool's approved loans that have not come back, which decide whether it can be borrowed.
// Exported so approving a loan asks the same question as the listing's availability does.
export async function activeLoans(
  ctx: QueryCtx,
  toolId: Id<"tools">,
): Promise<Doc<"loans">[]> {
  const approved = await ctx.db
    .query("loans")
    .withIndex("by_tool_status", (q) =>
      q.eq("toolId", toolId).eq("status", "approved"),
    )
    .collect();
  return approved.filter((loan) => loan.returnedAt === undefined);
}

// Requests on the tool that are still waiting for the owner's answer.
export async function pendingRequests(
  ctx: QueryCtx,
  toolId: Id<"tools">,
): Promise<Doc<"loans">[]> {
  return await ctx.db
    .query("loans")
    .withIndex("by_tool_status", (q) =>
      q.eq("toolId", toolId).eq("status", "requested"),
    )
    .collect();
}

// Calls off every request still waiting on the tool, and tells each borrower the listing is
// gone, all inside the caller's transaction. Approved loans are left as they are. Returns how
// many requests it cancelled. Exported so every way of taking a listing down does this the same
// way.
export async function cancelPendingRequests(
  ctx: MutationCtx,
  toolId: Id<"tools">,
): Promise<number> {
  const waiting = await pendingRequests(ctx, toolId);
  for (const loan of waiting) {
    await ctx.db.patch(loan._id, { status: "cancelled" });
    await emitLoanEvent(ctx, "listing_removed", loan);
  }
  return waiting.length;
}

// A listing as `viewer` is allowed to see it. A plain function, not a Convex one, so any module
// can call it with its own query context and every screen shows a listing the same way.
export async function toolSummary(
  ctx: QueryCtx,
  tool: Doc<"tools">,
  viewer: Doc<"users">,
): Promise<ToolSummary> {
  const isMine = tool.ownerId === viewer._id;
  const owner = isMine ? viewer : await ctx.db.get(tool.ownerId);
  const active = await activeLoans(ctx, tool._id);
  return {
    _id: tool._id,
    name: tool.name,
    category: tool.category,
    condition: tool.condition,
    description: tool.description,
    // A listing whose owner's row has been deleted still shows, under a neutral name, instead
    // of breaking the whole board.
    ownerFirstName: owner?.firstName ?? "Neighbour",
    ownerTrusted: owner?.trustedLender ?? false,
    availability: computeAvailability(active, todayUtc(Date.now())),
    isMine,
  };
}

// A control character is one below U+0020 or DEL (U+007F): it cannot be seen, and a tab or a line
// break would split a name across lines. The description may hold line breaks, so only names are
// checked.
const hasControlCharacter = (text: string) =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

const isCategory = (value: string): value is Category =>
  (CATEGORIES as readonly string[]).includes(value);
const isCondition = (value: string): value is Condition =>
  (CONDITIONS as readonly string[]).includes(value);

// The listing form's fields. Category and condition are plain strings here, and checked by
// checkListing: a value that never came from the form's lists has to come back as
// INVALID_INPUT like any other bad input, and Convex's own argument check would refuse it with
// a generic error instead.
const listingArgs = {
  name: v.string(),
  category: v.string(),
  condition: v.string(),
  description: v.string(),
};

// The listing as the owner typed it, trimmed and checked against the limits. A call that skips
// the form gets the same answer as one that does not. Lengths count UTF-16 units, the way a
// browser's maxLength does.
function checkListing(input: {
  name: string;
  category: string;
  condition: string;
  description: string;
}) {
  const name = input.name.trim();
  const description = input.description.trim();
  const { category, condition } = input;
  if (name.length < LIMITS.toolNameMin || name.length > LIMITS.toolNameMax) {
    fail(
      "INVALID_INPUT",
      `The name must be ${LIMITS.toolNameMin} to ${LIMITS.toolNameMax} characters.`,
    );
  }
  // Trimming has taken a tab or a line break off either end, so what is left is inside the name.
  if (hasControlCharacter(name)) {
    fail(
      "INVALID_INPUT",
      "The name can't contain line breaks or other control characters.",
    );
  }
  if (description.length > LIMITS.descriptionMax) {
    fail(
      "INVALID_INPUT",
      `The description can be at most ${LIMITS.descriptionMax} characters.`,
    );
  }
  if (!isCategory(category)) {
    fail("INVALID_INPUT", "Choose a category from the list.");
  }
  if (!isCondition(condition)) {
    fail("INVALID_INPUT", "Choose a condition from the list.");
  }
  return { name, category, condition, description };
}

// The listing, for its owner to change. A removed listing is gone for everyone, its owner
// included, so it is NOT_FOUND whoever asks, and ownership is only checked after that.
async function ownLiveTool(
  ctx: QueryCtx,
  user: Doc<"users">,
  toolId: Id<"tools">,
): Promise<Doc<"tools">> {
  const tool = await ctx.db.get(toolId);
  if (tool === null || !isLive(tool)) {
    fail("NOT_FOUND", "That listing doesn't exist any more.");
  }
  if (tool.ownerId !== user._id) {
    fail("FORBIDDEN", "Only the owner can change this listing.");
  }
  return tool;
}

// The one function open to anyone, signed in or not: the name and category of each tool that is
// not removed and not on loan today. No owner, no description, no loans. A tool booked for a
// later date is listed: it can still be borrowed before then, and on other dates.
export const listPublic = query({
  args: {},
  handler: async (ctx) => {
    const today = todayUtc(Date.now());
    const tools = (await ctx.db.query("tools").collect()).filter(isLive);
    const rows = await Promise.all(
      tools.map(async (tool) => {
        const { kind } = computeAvailability(
          await activeLoans(ctx, tool._id),
          today,
        );
        return kind === "on_loan"
          ? null
          : { _id: tool._id, name: tool.name, category: tool.category };
      }),
    );
    return rows
      .filter((row) => row !== null)
      .sort((a, b) => a.name.localeCompare(b.name, "en"));
  },
});

// Every listing, newest first, optionally one category.
export const list = userQuery({
  args: { category: v.optional(vCategory) },
  handler: async (ctx, { category }) => {
    const tools =
      category === undefined
        ? await ctx.db.query("tools").order("desc").collect()
        : await ctx.db
            .query("tools")
            .withIndex("by_category", (q) => q.eq("category", category))
            .order("desc")
            .collect();
    return await Promise.all(
      tools.filter(isLive).map((tool) => toolSummary(ctx, tool, ctx.user)),
    );
  },
});

// One listing. A removed one reads as missing to everyone but an admin.
export const get = userQuery({
  args: { toolId: v.id("tools") },
  handler: async (ctx, { toolId }) => {
    const tool = await ctx.db.get(toolId);
    if (tool === null) return null;
    if (!isLive(tool) && ctx.user.role !== "admin") return null;
    return await toolSummary(ctx, tool, ctx.user);
  },
});

// The caller's own listings, newest first, each with how many requests are waiting on it.
export const mine = userQuery({
  args: {},
  handler: async (ctx) => {
    const tools = await ctx.db
      .query("tools")
      .withIndex("by_owner", (q) => q.eq("ownerId", ctx.user._id))
      .order("desc")
      .collect();
    return await Promise.all(
      tools.filter(isLive).map(async (tool) => ({
        ...(await toolSummary(ctx, tool, ctx.user)),
        pendingCount: (await pendingRequests(ctx, tool._id)).length,
      })),
    );
  },
});

export const create = userMutation({
  args: listingArgs,
  handler: async (ctx, args) => {
    const listing = checkListing(args);
    await enforceLimit(ctx, "createTool", ctx.user._id);
    return await ctx.db.insert("tools", { ownerId: ctx.user._id, ...listing });
  },
});

export const update = userMutation({
  args: { toolId: v.id("tools"), ...listingArgs },
  handler: async (ctx, { toolId, ...input }) => {
    const tool = await ownLiveTool(ctx, ctx.user, toolId);
    await ctx.db.patch(tool._id, checkListing(input));
    return null;
  },
});

// The owner takes a listing down. It is kept, marked removed, so the loans on it still make
// sense. Refused while a loan that was approved has not been returned.
export const remove = userMutation({
  args: { toolId: v.id("tools") },
  handler: async (ctx, { toolId }) => {
    const tool = await ownLiveTool(ctx, ctx.user, toolId);
    if ((await activeLoans(ctx, tool._id)).length > 0) {
      fail(
        "CONFLICT",
        "This tool has an approved loan that hasn't been returned. A booking that hasn't started can be called off, and a loan that's out must be marked returned, before you remove the listing.",
      );
    }
    // Everyone still waiting for an answer is told their request is off.
    await cancelPendingRequests(ctx, tool._id);
    await ctx.db.patch(tool._id, {
      removedAt: Date.now(),
      removedBy: ctx.user._id,
    });
    return null;
  },
});
