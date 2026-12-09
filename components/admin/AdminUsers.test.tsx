import { ConvexError } from "convex/values";
import { toast } from "sonner";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import { runTrustedChange } from "./AdminUsers";

vi.mock("convex/react", () => ({
  useMutation: () => vi.fn(),
  useQuery: () => undefined,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const ada = { _id: "u17abc" as Id<"users">, name: "Ada Lovelace" };

beforeEach(() => {
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("runTrustedChange", () => {
  // Marking and un-marking take the same two arguments, so only the flag tells them apart.
  test("marks the member a Trusted Lender with their id and true, and says who", async () => {
    const setTrusted = vi.fn().mockResolvedValue(null);
    await runTrustedChange(ada, true, setTrusted);
    expect(setTrusted).toHaveBeenCalledExactlyOnceWith({
      userId: ada._id,
      trusted: true,
    });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "Ada Lovelace is now a Trusted Lender.",
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  test("takes the badge away with their id and false, and says who", async () => {
    const setTrusted = vi.fn().mockResolvedValue(null);
    await runTrustedChange(ada, false, setTrusted);
    expect(setTrusted).toHaveBeenCalledExactlyOnceWith({
      userId: ada._id,
      trusted: false,
    });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "Ada Lovelace is no longer a Trusted Lender.",
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  test("shows the server's own message when it refuses", async () => {
    const message = "That member doesn't exist.";
    const setTrusted = vi
      .fn()
      .mockRejectedValue(new ConvexError({ code: "NOT_FOUND", message }));
    await runTrustedChange(ada, true, setTrusted);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(toast.success).not.toHaveBeenCalled();
  });

  test("shows a plain message, never the details, for any other failure", async () => {
    const setTrusted = vi
      .fn()
      .mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:3210"));
    await runTrustedChange(ada, true, setTrusted);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Something went wrong. Please try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  // The switch waits while the server answers, and comes back when this is over.
  test("finishes even when the call fails, so the switch can come back", async () => {
    const setTrusted = vi.fn().mockRejectedValue(new Error("offline"));
    await expect(
      runTrustedChange(ada, true, setTrusted),
    ).resolves.toBeUndefined();
  });
});
