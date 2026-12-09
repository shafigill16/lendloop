import { ConvexError } from "convex/values";

// What to show when a call to Convex fails, for a toast or an inline message.
//
// The server refuses with ConvexError({ code, message }) and writes the message for people, so
// that is the only text shown. Any other error (a dropped connection, a bug, an unexpected
// server failure) can carry internal details, so it gets the plain fallback instead.
export function messageFrom(err: unknown): string {
  if (err instanceof ConvexError) {
    const data: unknown = err.data;
    if (typeof data === "object" && data !== null && "message" in data) {
      const { message } = data;
      if (typeof message === "string" && message.trim() !== "") return message;
    }
  }
  return "Something went wrong. Please try again.";
}
