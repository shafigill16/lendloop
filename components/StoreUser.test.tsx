import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isMeLoading, STORE_FAILED_TOAST_ID, storeAccount } from "./StoreUser";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }));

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

describe("storeAccount", () => {
  const MESSAGE =
    "We couldn't finish setting up your account. Please refresh the page.";
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.dismiss).mockClear();
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    logged.mockRestore();
  });

  // Until users.store has worked, every page stays on its loading state. A message that faded
  // away would leave the person looking at grey bars with no word about why.
  test("when users.store fails, the message stays up until it is dealt with", async () => {
    await storeAccount(() => Promise.reject(new Error("offline")));

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(MESSAGE, {
      id: STORE_FAILED_TOAST_ID,
      duration: Infinity,
    });
  });

  // A second failure takes the place of the first, rather than piling up a second message.
  test("keeps to one message by giving it the same id every time", async () => {
    await storeAccount(() => Promise.reject(new Error("offline")));
    await storeAccount(() => Promise.reject(new Error("still offline")));

    const ids = vi.mocked(toast.error).mock.calls.map(([, options]) => options?.id);
    expect(ids).toEqual([STORE_FAILED_TOAST_ID, STORE_FAILED_TOAST_ID]);
  });

  test("keeps the details in the console and out of the message", async () => {
    const failure = new Error("connect ECONNREFUSED 10.0.0.5:3210");
    await storeAccount(() => Promise.reject(failure));

    expect(logged).toHaveBeenCalledExactlyOnceWith("users.store failed", failure);
    expect(vi.mocked(toast.error).mock.calls[0][0]).not.toContain("ECONNREFUSED");
  });

  test("always finishes, so a failure is never left unhandled", async () => {
    await expect(
      storeAccount(() => Promise.reject(new Error("offline"))),
    ).resolves.toBeUndefined();
  });

  test("says nothing when users.store works, and takes down an earlier failure message", async () => {
    await storeAccount(() => Promise.resolve("u1"));

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.dismiss).toHaveBeenCalledExactlyOnceWith(STORE_FAILED_TOAST_ID);
  });
});
