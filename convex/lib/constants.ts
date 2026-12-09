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
// as "declined" (by the owner) or "cancelled" (by the borrower). "pending" is only an outbox status.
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
  "cancelled",
  "returned",
  "listing_removed",
] as const;
export type LoanEventType = (typeof LOAN_EVENT_TYPES)[number];

export const LIMITS = {
  toolNameMin: 2,
  toolNameMax: 60,
  descriptionMax: 280,
  reasonMin: 3,
  reasonMax: 200,
  loanMaxDays: 30,
} as const;
