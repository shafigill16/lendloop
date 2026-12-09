import { describe, expect, test } from "vitest";
import { isMeLoading } from "./StoreUser";

const signedIn = { isLoading: false, isAuthenticated: true };
const signedOut = { isLoading: false, isAuthenticated: false };
const person = { firstName: "Ada", role: "user" };

describe("isMeLoading", () => {
  test("is loading while sign-in is still being checked", () => {
    expect(isMeLoading({ isLoading: true, isAuthenticated: false }, null)).toBe(
      true,
    );
    expect(isMeLoading({ isLoading: true, isAuthenticated: false }, person)).toBe(
      true,
    );
  });

  test("is loading while the query has not answered", () => {
    expect(isMeLoading(signedIn, undefined)).toBe(true);
    expect(isMeLoading(signedOut, undefined)).toBe(true);
  });

  // Right after sign-up users.me is null until users.store has run. Pages must wait, not
  // show an error or "not found".
  test("is loading when signed in but not stored yet", () => {
    expect(isMeLoading(signedIn, null)).toBe(true);
  });

  test("is done once the person's record has arrived", () => {
    expect(isMeLoading(signedIn, person)).toBe(false);
  });

  test("is done, with nobody there, when signed out", () => {
    expect(isMeLoading(signedOut, null)).toBe(false);
  });
});
