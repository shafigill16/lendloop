import { ConvexError } from "convex/values";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import { BusyButton, runRemindersNow, runRetry } from "./AutomationHealth";

vi.mock("convex/react", () => ({
  useMutation: () => vi.fn(),
  useQuery: () => undefined,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const outboxId = "o17abc" as Id<"outbox">;

beforeEach(() => {
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("runRetry", () => {
  // True when it worked: the row leaves the list then, and the page puts focus where it can stay.
  test("sends the email's id, says it is queued again, and gives back true", async () => {
    const retry = vi.fn().mockResolvedValue(null);
    await expect(runRetry(retry, outboxId)).resolves.toBe(true);
    expect(retry).toHaveBeenCalledExactlyOnceWith({ outboxId });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Queued again.");
    expect(toast.error).not.toHaveBeenCalled();
  });

  // For example an email that another admin sent again a moment ago.
  test("shows the server's own message when it refuses", async () => {
    const message =
      "Only an email that failed, or that the daily limit turned away, can be sent again.";
    const retry = vi
      .fn()
      .mockRejectedValue(new ConvexError({ code: "CONFLICT", message }));
    // The email is still in the list, so there is nowhere else for focus to go: false.
    await expect(runRetry(retry, outboxId)).resolves.toBe(false);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(toast.success).not.toHaveBeenCalled();
  });

  test("shows a plain message, never the details, for any other failure", async () => {
    const retry = vi
      .fn()
      .mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:3210"));
    await runRetry(retry, outboxId);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Something went wrong. Please try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  // The button waits while the server answers, and comes back when this is over.
  test("finishes even when the call fails, so the button can come back, and gives back false", async () => {
    const retry = vi.fn().mockRejectedValue(new Error("offline"));
    await expect(runRetry(retry, outboxId)).resolves.toBe(false);
  });
});

describe("runRemindersNow", () => {
  test("asks for the run, and says where the results will show", async () => {
    const start = vi.fn().mockResolvedValue(null);
    await runRemindersNow(start);
    expect(start).toHaveBeenCalledExactlyOnceWith();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "Reminders started. Results show here in a minute.",
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  // The server allows an admin six runs an hour.
  test("shows the server's own message when it refuses", async () => {
    const message = "You're doing that too often. Try again in 12 minutes.";
    const start = vi
      .fn()
      .mockRejectedValue(new ConvexError({ code: "RATE_LIMITED", message }));
    await runRemindersNow(start);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(toast.success).not.toHaveBeenCalled();
  });

  test("shows a plain message, never the details, for any other failure", async () => {
    const start = vi.fn().mockRejectedValue(new Error("Server Error"));
    await runRemindersNow(start);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Something went wrong. Please try again.",
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  test("finishes even when the call fails, so the button can come back", async () => {
    const start = vi.fn().mockRejectedValue(new Error("offline"));
    await expect(runRemindersNow(start)).resolves.toBeUndefined();
  });
});

// The opening tag and the words of the one button in some markup.
function button(html: string): { attributes: string; label: string } {
  const [, attributes, label] =
    /<button([^>]*)>([\s\S]*?)<\/button>/.exec(html) ?? [];
  return { attributes, label: label.replace(/<[^>]*>/g, "").trim() };
}

describe("BusyButton", () => {
  const markup = (busy: boolean) =>
    renderToStaticMarkup(
      <BusyButton busy={busy} busyLabel="Retrying..." aria-label="Retry it">
        Retry
      </BusyButton>,
    );

  test("says what it is for, and is on, while nothing is out", () => {
    const { attributes, label } = button(markup(false));
    expect(label).toBe("Retry");
    expect(attributes).not.toContain('disabled=""');
  });

  test("says what is going on, and is off, while the call is out", () => {
    const { attributes, label } = button(markup(true));
    expect(label).toBe("Retrying...");
    expect(attributes).toContain('disabled=""');
  });

  test("is a plain button that submits nothing, and keeps the rest it is given", () => {
    const { attributes } = button(markup(false));
    expect(attributes).toContain('type="button"');
    expect(attributes).toContain('aria-label="Retry it"');
  });

  // The button is off for its own reason (a call is out) and for one the page gives it. Either is
  // enough, and neither undoes the other.
  describe("with a disabled of its own from the page", () => {
    const withDisabled = (busy: boolean, disabled: boolean | undefined) =>
      button(
        renderToStaticMarkup(
          <BusyButton busy={busy} busyLabel="Starting..." disabled={disabled}>
            Run it
          </BusyButton>,
        ),
      );

    test("is off when the page says so, though no call is out, and keeps its words", () => {
      const { attributes, label } = withDisabled(false, true);
      expect(attributes).toContain('disabled=""');
      expect(label).toBe("Run it");
    });

    test("stays off while a call is out, whatever the page says", () => {
      for (const disabled of [false, undefined, true]) {
        const { attributes, label } = withDisabled(true, disabled);
        expect(attributes).toContain('disabled=""');
        expect(label).toBe("Starting...");
      }
    });

    test("is on when nothing is out and the page does not turn it off", () => {
      for (const disabled of [false, undefined]) {
        expect(withDisabled(false, disabled).attributes).not.toContain('disabled=""');
      }
    });
  });
});
