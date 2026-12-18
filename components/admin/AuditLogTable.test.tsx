import { describe, expect, test } from "vitest";
import { actionLabel } from "./AuditLogTable";

describe("actionLabel", () => {
  test("reads each action the server logs in plain words", () => {
    expect(actionLabel("tool.removed")).toBe("Listing removed");
    expect(actionLabel("user.trusted")).toBe("Trusted Lender added");
    expect(actionLabel("user.untrusted")).toBe("Trusted Lender removed");
    expect(actionLabel("user.admin_granted")).toBe("Admin granted");
    expect(actionLabel("user.admin_revoked")).toBe("Admin revoked");
    expect(actionLabel("automation.retried")).toBe("Notification retried");
    expect(actionLabel("automation.reminders_run")).toBe(
      "Overdue reminders run",
    );
    expect(actionLabel("automation.paused")).toBe("Notifications paused");
    expect(actionLabel("automation.resumed")).toBe("Notifications resumed");
    expect(actionLabel("reviewer.link_used")).toBe("Reviewer link used");
  });

  test("shows an action it has no words for as it was stored", () => {
    expect(actionLabel("tool.restored")).toBe("tool.restored");
    expect(actionLabel("")).toBe("");
  });

  // The labels are looked up by name, and an object also has names of its own.
  test("does not mistake a name every object has for an action", () => {
    for (const action of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(actionLabel(action)).toBe(action);
    }
  });
});
