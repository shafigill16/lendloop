import type { ErrorEvent } from "@sentry/nextjs";
import { describe, expect, it } from "vitest";
import { scrubEvent } from "./sentry-scrub";

function event(overrides: Record<string, unknown>): ErrorEvent {
  return { type: undefined, ...overrides } as ErrorEvent;
}

describe("scrubEvent", () => {
  it("removes an address from the message, exception text and breadcrumbs", () => {
    const out = scrubEvent(
      event({
        message: "Could not send to jo.smith+loans@example.com today",
        exception: {
          values: [{ type: "Error", value: "bad address jo.smith@example.com" }],
        },
        breadcrumbs: [
          { category: "console", message: "sent to a.b@example.org" },
          { category: "fetch", data: { note: "reply-to c@example.net" } },
        ],
      }),
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain("@example");
    expect(out.message).toContain("Could not send to");
    expect(out.message).toContain("today");
  });

  it("removes an address that is percent-encoded in a URL", () => {
    const out = scrubEvent(event({ request: { url: "https://lendloop.example/x?who=jo%40example.com" } }));
    expect(JSON.stringify(out)).not.toMatch(/example\.com/);
  });

  it("drops the code and token query parameters from the request URL and keeps the others", () => {
    const out = scrubEvent(
      event({
        request: {
          url: "https://lendloop.example/review?code=SECRETCODE&page=2&token=SECRETTOKEN#top",
          query_string: "code=SECRETCODE&page=2&token=SECRETTOKEN",
        },
      }),
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain("SECRETCODE");
    expect(text).not.toContain("SECRETTOKEN");
    expect(out.request?.url).toBe("https://lendloop.example/review?page=2#top");
    expect(out.request?.query_string).toBe("page=2");
  });

  it("drops a query that holds only code or token", () => {
    const out = scrubEvent(event({ request: { url: "https://lendloop.example/review?code=SECRETCODE" } }));
    expect(out.request?.url).toBe("https://lendloop.example/review");
  });

  it("drops code and token wherever a URL appears: messages, breadcrumbs, tags, transaction name", () => {
    const out = scrubEvent(
      event({
        message: "failed at https://lendloop.example/review?token=SECRETTOKEN",
        transaction: "/review?code=SECRETCODE",
        tags: { page: "https://lendloop.example/a?Code=SECRETCODE" },
        breadcrumbs: [
          { category: "navigation", data: { from: "/x", to: "/review?code=SECRETCODE&ok=1" } },
        ],
      }),
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain("SECRETCODE");
    expect(text).not.toContain("SECRETTOKEN");
    expect(text).toContain("ok=1");
  });

  it("handles a query string that is an object or a list of pairs", () => {
    const asObject = scrubEvent(
      event({ request: { query_string: { code: "SECRETCODE", page: "2" } } }),
    );
    expect(JSON.stringify(asObject)).not.toContain("SECRETCODE");
    expect(JSON.stringify(asObject)).toContain("page");
    const asPairs = scrubEvent(
      event({ request: { query_string: [["token", "SECRETTOKEN"], ["page", "2"]] } }),
    );
    expect(JSON.stringify(asPairs)).not.toContain("SECRETTOKEN");
    expect(JSON.stringify(asPairs)).toContain("page");
  });

  it("removes user identity, cookies and request bodies if any reach the event", () => {
    const out = scrubEvent(
      event({
        user: { id: "u1", email: "x@example.com", ip_address: "1.2.3.4" },
        request: { url: "https://lendloop.example/", cookies: { s: "v" }, data: { a: 1 }, method: "POST" },
      }),
    );
    expect(out.user).toBeUndefined();
    expect(out.request?.cookies).toBeUndefined();
    expect(out.request?.data).toBeUndefined();
    expect(out.request?.method).toBe("POST");
  });

  it("returns an event with none of these unchanged, and does not change the input", () => {
    const input = event({
      message: "Something broke at https://lendloop.example/loans?page=2",
      level: "error",
      timestamp: 1700000000,
      exception: { values: [{ type: "TypeError", value: "x is not a function" }] },
      breadcrumbs: [{ category: "ui.click", message: "button#save" }],
      tags: { runtime: "node" },
    });
    const copy = structuredClone(input);
    expect(scrubEvent(input)).toEqual(copy);
    expect(input).toEqual(copy);
  });

  it("scrubs a very long run of letters and dots with no at sign quickly", () => {
    const long = "a.".repeat(100_000);
    const started = performance.now();
    const out = scrubEvent(event({ message: long, extra: { blob: "A".repeat(200_000) } }));
    expect(performance.now() - started).toBeLessThan(500);
    expect(out.message).toBe(long);
  });

  it("scrubs a long run before an address, and an address with a long domain, quickly", () => {
    const started = performance.now();
    const out = scrubEvent(
      event({
        message: `${"a.".repeat(50_000)}jo@example.com and x@${"b".repeat(50_000)}`,
      }),
    );
    expect(performance.now() - started).toBeLessThan(500);
    expect(out.message).not.toContain("jo@example.com");
  });

  it("does not loop on a circular event", () => {
    const loop: Record<string, unknown> = { message: "a@example.com" };
    loop.self = loop;
    expect(() => scrubEvent(event({ extra: loop }))).not.toThrow();
  });
});
