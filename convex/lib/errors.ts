import { ConvexError } from "convex/values";

export type ErrorCode =
  | "NOT_AUTHENTICATED"
  | "USER_NOT_STORED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "INVALID_INPUT"
  | "CONFLICT"
  | "RATE_LIMITED";

// Every refusal goes through here, so the client always gets { code, message }.
export function fail(code: ErrorCode, message: string): never {
  throw new ConvexError({ code, message });
}
