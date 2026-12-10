import { ConvexError } from "convex/values";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import { LIMITS } from "@/convex/lib/constants";
import {
  cleanReason,
  RemoveListingForm,
  removalNotice,
  submitRemoval,
} from "./AdminListings";

vi.mock("convex/react", () => ({
  useMutation: () => vi.fn(),
  useQuery: () => undefined,
}));

const toolId = "k17abc" as Id<"tools">;
const RULE = "The reason must be 3 to 200 characters.";

describe("cleanReason", () => {
  test("is the reason itself when it is long enough", () => {
    expect(cleanReason("Not a tool")).toBe("Not a tool");
  });

  test("takes the spaces off both ends", () => {
    expect(cleanReason("  Not a tool \n")).toBe("Not a tool");
  });

  // The server counts the trimmed text, so a reason of spaces is no reason.
  test("is nothing for an empty reason or one that is only spaces", () => {
    for (const reason of ["", " ", "   \n\t  "]) {
      expect(cleanReason(reason)).toBeNull();
    }
  });

  test("needs 3 characters once trimmed, and no more", () => {
    expect(LIMITS.reasonMin).toBe(3);
    expect(cleanReason("ab")).toBeNull();
    expect(cleanReason("  ab  ")).toBeNull();
    expect(cleanReason("abc")).toBe("abc");
    expect(cleanReason("  abc  ")).toBe("abc");
  });

  test("allows 200 characters once trimmed, and no more", () => {
    expect(LIMITS.reasonMax).toBe(200);
    expect(cleanReason("x".repeat(200))).toBe("x".repeat(200));
    expect(cleanReason(`  ${"x".repeat(200)}  `)).toBe("x".repeat(200));
    expect(cleanReason("x".repeat(201))).toBeNull();
  });
});

describe("submitRemoval", () => {
  test("sends the listing's id and the trimmed reason, and says nothing when it worked", async () => {
    const remove = vi.fn().mockResolvedValue(null);
    await expect(
      submitRemoval(remove, toolId, "  Not a real tool. "),
    ).resolves.toBeNull();
    expect(remove).toHaveBeenCalledExactlyOnceWith({
      toolId,
      reason: "Not a real tool.",
    });
  });

  // The button is off for these, but nothing else may be able to send them either.
  test("sends nothing for a reason the server would refuse, and says why", async () => {
    for (const reason of ["", "   ", "ab", "x".repeat(201)]) {
      const remove = vi.fn().mockResolvedValue(null);
      await expect(submitRemoval(remove, toolId, reason)).resolves.toBe(RULE);
      expect(remove).not.toHaveBeenCalled();
    }
  });

  // For example a listing that another admin took down a moment ago.
  test("gives back the server's own words when it refuses", async () => {
    const message = "That listing has already been removed.";
    const remove = vi
      .fn()
      .mockRejectedValue(new ConvexError({ code: "CONFLICT", message }));
    await expect(submitRemoval(remove, toolId, "Not a tool")).resolves.toBe(
      message,
    );
  });

  test("gives back a plain message, never the details, for any other failure", async () => {
    const remove = vi
      .fn()
      .mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:3210"));
    await expect(submitRemoval(remove, toolId, "Not a tool")).resolves.toBe(
      "Something went wrong. Please try again.",
    );
  });
});

const form = () =>
  renderToStaticMarkup(
    <RemoveListingForm toolId={toolId} onDone={() => {}} onCancel={() => {}} />,
  );

// The opening tag and the label of the form's buttons.
const buttons = (html: string) =>
  [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map(
    ([, attributes, label]) => ({ attributes, label }),
  );

describe("RemoveListingForm", () => {
  test("asks for a reason, which it requires and holds to the limit", () => {
    const html = form();
    expect(html).toContain(">Reason</label>");
    expect(html).toContain('maxLength="200"');
    expect(html).toContain('required=""');
    expect(html).toContain("3 to 200 characters");
    expect(html).toContain(">0/200</p>");
  });

  // Nothing has been typed yet, so the removal cannot be sent.
  test("starts with the Remove listing button off", () => {
    const [cancel, remove] = buttons(form());
    expect(cancel.label).toBe("Cancel");
    expect(cancel.attributes).not.toContain('disabled=""');
    expect(remove.label).toBe("Remove listing");
    expect(remove.attributes).toContain('type="submit"');
    expect(remove.attributes).toContain('disabled=""');
  });

  test("shows no error before anything has been sent", () => {
    expect(form()).not.toContain('role="alert"');
  });

  // The reason is not for the audit log alone: the email that tells the owner the listing is down
  // carries it, as the admin wrote it. So the admin is told that where they write it.
  test("says where the reason goes: the audit log, and an email to the listing's owner", () => {
    const html = form();
    expect(html).toContain(
      "It goes in the audit log and is sent to the listing&#x27;s owner in an email.",
    );
    // The limits are still said in front of it.
    expect(html).toContain("3 to 200 characters. It goes in the audit log");
  });
});

// What the dialog says before the listing is taken down. The owner is emailed, with the reason, so
// that is said here too, next to what else happens.
describe("removalNotice", () => {
  const notice = removalNotice("Cordless drill", "Ada Lovelace");

  test("says the listing comes down for everyone, its owner included", () => {
    expect(notice).toContain(
      "Cordless drill will come down for everyone, Ada Lovelace included.",
    );
  });

  test("says the owner is emailed about it, with the reason that is given", () => {
    expect(notice).toContain("Ada Lovelace is emailed about it, with the reason you give.");
  });

  test("still says what happens to the requests and the loans, and that it is final", () => {
    expect(notice).toContain(
      "Requests still waiting on it are called off, and the people who asked are told.",
    );
    expect(notice).toContain(
      "A loan that is already out stays as it is, so it can still be marked returned.",
    );
    expect(notice).toContain("This can't be undone.");
  });

  test("names the listing and the owner as they are given, whatever they hold", () => {
    expect(removalNotice("Drill <b>2</b>", "O'Neil & Sons")).toContain(
      "Drill <b>2</b> will come down for everyone, O'Neil & Sons included.",
    );
  });
});
