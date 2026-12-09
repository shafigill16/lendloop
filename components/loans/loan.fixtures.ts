import type { Id } from "@/convex/_generated/dataModel";
import type { LoanView } from "@/convex/loans";

// A loan as the borrower, Bob, sees it: Ada's drill, asked for and not yet answered. Tests change
// only what they are about. Used by tests alone; nothing in the app imports it.
export const aLoan = (changes: Partial<LoanView> = {}): LoanView => ({
  _id: "j57abc" as Id<"loans">,
  toolId: "k17abc" as Id<"tools">,
  toolName: "Cordless drill",
  toolRemoved: false,
  startDate: "2026-12-21",
  endDate: "2026-12-24",
  status: "requested",
  overdue: false,
  started: false,
  ownerFirstName: "Ada",
  borrowerFirstName: "Bob",
  isOwner: false,
  isBorrower: true,
  createdAt: 1_765_000_000_000,
  ...changes,
});
