import { v } from "convex/values";
import {
  CATEGORIES,
  CONDITIONS,
  LOAN_EVENT_TYPES,
  LOAN_STATUSES,
} from "./constants";

// One v.literal per value, so the validators can never drift from the lists in constants.ts.
function literalUnion<T extends string>(values: readonly T[]) {
  return v.union(...values.map((value) => v.literal(value)));
}

export const vCategory = literalUnion(CATEGORIES);
export const vCondition = literalUnion(CONDITIONS);
export const vLoanStatus = literalUnion(LOAN_STATUSES);
export const vLoanEventType = literalUnion(LOAN_EVENT_TYPES);
