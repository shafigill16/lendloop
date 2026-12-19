// The privacy page is plain text on a static page: it needs no sign-in and no providers, so it is
// drawn here with nothing around it.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import PrivacyPage, { metadata } from "@/app/privacy/page";

const html = renderToStaticMarkup(<PrivacyPage />);
const text = html
  .replace(/<[^>]*>/g, " ")
  .replace(/&#x27;/g, "'")
  .replace(/\s+/g, " ")
  .trim();

describe("the privacy page", () => {
  test("is titled Privacy and has a Privacy heading", () => {
    expect(metadata.title).toBe("Privacy");
    expect(html).toMatch(/<h1[^>]*>Privacy<\/h1>/);
  });

  test("names every service that handles the data", () => {
    for (const name of [
      "Clerk",
      "Convex",
      "Vercel",
      "Resend",
      "n8n",
      "AWS",
      "Sentry",
      "Google",
    ]) {
      expect(text).toContain(name);
    }
  });

  test("says what it is and the date of the last update", () => {
    expect(text).toContain("demonstration project");
    expect(text).toContain("2026-12-19");
  });

  test("says people invited to the admin screens see whole names, listings and loans, not email addresses", () => {
    expect(text).toContain(
      "People the operator invites to look at the admin screens also see members' whole names, listings and loans, but not email addresses.",
    );
  });

  test("leads to the project's issues page for deletion and questions", () => {
    expect(html).toContain('href="https://github.com/shafigill16/lendloop/issues"');
  });

  test("holds no email address, no @ at all", () => {
    expect(text).not.toContain("@");
    expect(html).not.toContain("@");
  });

  test("stays under 450 words", () => {
    expect(text.split(" ").length).toBeLessThan(450);
  });
});
