// Plain values shared by the Convex functions and the UI. Nothing here imports anything,
// so it is safe to load from the browser too.

export const CATEGORIES = [
  "power-tools",
  "hand-tools",
  "garden",
  "kitchen",
  "camping",
  "cleaning",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
  "power-tools": "Power tools",
  "hand-tools": "Hand tools",
  garden: "Garden",
  kitchen: "Kitchen",
  camping: "Camping",
  cleaning: "Cleaning",
  other: "Other",
};

export const CONDITIONS = ["new", "good", "fair", "worn"] as const;
export type Condition = (typeof CONDITIONS)[number];

export const CONDITION_LABELS: Record<Condition, string> = {
  new: "New",
  good: "Good",
  fair: "Fair",
  worn: "Worn",
};

// A borrow request starts as "requested" and goes requested, approved, returned. It can also end
// as "declined" (by the owner) or "cancelled". Cancelled covers a request the borrower withdrew,
// a booking (an approved loan whose first day has not come) that either side called off, and a
// request that was still waiting when its listing came down. "pending" is only an outbox status.
export const LOAN_STATUSES = [
  "requested",
  "approved",
  "declined",
  "cancelled",
  "returned",
] as const;
export type LoanStatus = (typeof LOAN_STATUSES)[number];

export const LOAN_EVENT_TYPES = [
  "requested",
  "approved",
  "declined",
  // The borrower cancelled a request or a booking.
  "cancelled",
  // The owner called off a booking they had approved.
  "called_off",
  "returned",
  "listing_removed",
  // An admin took the listing down, and its owner is told why. Unlike the others it is about a
  // listing and no loan.
  "listing_taken_down",
] as const;
export type LoanEventType = (typeof LOAN_EVENT_TYPES)[number];

// How long an email that was handed to n8n may go without a report back before an admin is told of it:
// 15 minutes, in milliseconds. n8n answers a request at once and reports how the email went within
// seconds, so a quarter of an hour with no word means it was most likely lost.
export const AWAITING_REPORT_MS = 15 * 60_000;

// Overdue reminders stop after this many days past a loan's last day: a loan is due a reminder only
// while it is 1 to this many days overdue (UTC days).
export const REMINDER_MAX_DAYS = 14;

export const LIMITS = {
  toolNameMin: 2,
  toolNameMax: 60,
  descriptionMax: 280,
  reasonMin: 3,
  reasonMax: 200,
  loanMaxDays: 30,
  // How far ahead a loan may start: no later than this many days after today.
  maxLeadDays: 365,
} as const;
