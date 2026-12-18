import { describe, expect, it } from "vitest";
import { authorizedPartiesFor, buildCsp, cspFromEnv } from "./csp";

const base = {
  clerkFrontendApi: "https://clerk.lendloop.example",
  convexUrl: "https://happy-animal-123.convex.cloud",
  reportOnly: false,
};

// The sources listed for one directive, e.g. directive(csp, "connect-src").
function directive(value: string, name: string): string[] {
  const part = value.split(";").map((p) => p.trim()).find((p) => p.startsWith(`${name} `));
  if (!part) throw new Error(`no ${name} directive in: ${value}`);
  return part.split(/\s+/).slice(1);
}

describe("buildCsp", () => {
  it("forbids framing, plugins, a changed base and foreign form targets", () => {
    const { value } = buildCsp(base);
    expect(directive(value, "frame-ancestors")).toEqual(["'none'"]);
    expect(directive(value, "object-src")).toEqual(["'none'"]);
    expect(directive(value, "base-uri")).toEqual(["'self'"]);
    expect(directive(value, "form-action")).toEqual(["'self'"]);
    expect(directive(value, "default-src")).toEqual(["'self'"]);
  });

  it("never allows unsafe-eval", () => {
    expect(buildCsp(base).value).not.toContain("unsafe-eval");
    expect(buildCsp({ ...base, sentryIngest: "https://o1.ingest.sentry.io" }).value).not.toContain(
      "unsafe-eval",
    );
  });

  it("allows Next.js inline scripts plus Clerk and the challenge host, nothing else", () => {
    const scripts = directive(buildCsp(base).value, "script-src");
    expect(scripts).toEqual([
      "'self'",
      "'unsafe-inline'",
      "https://clerk.lendloop.example",
      "https://challenges.cloudflare.com",
      "https://*.protect.clerk.com",
    ]);
  });

  it("lets the browser reach Convex over https and its wss twin, Clerk and Sentry", () => {
    const connect = directive(
      buildCsp({ ...base, sentryIngest: "https://o1.ingest.sentry.io" }).value,
      "connect-src",
    );
    expect(connect).toContain("'self'");
    expect(connect).toContain("https://happy-animal-123.convex.cloud");
    expect(connect).toContain("wss://happy-animal-123.convex.cloud");
    expect(connect).toContain("https://clerk.lendloop.example");
    expect(connect).toContain("https://o1.ingest.sentry.io");
  });

  it("makes the wss host equal the Convex host", () => {
    const connect = directive(buildCsp(base).value, "connect-src");
    const https = connect.find((s) => s.startsWith("https://") && s.includes("convex"));
    const wss = connect.find((s) => s.startsWith("wss://"));
    expect(new URL(https!).host).toBe(new URL(wss!).host);
  });

  it("uses ws:// for a local http Convex URL", () => {
    const connect = directive(
      buildCsp({ ...base, convexUrl: "http://127.0.0.1:3210" }).value,
      "connect-src",
    );
    expect(connect).toContain("http://127.0.0.1:3210");
    expect(connect).toContain("ws://127.0.0.1:3210");
  });

  it("allows Clerk images, data images, the challenge frame and the accounts host", () => {
    const { value } = buildCsp({ ...base, clerkAccountsHost: "https://accounts.lendloop.example" });
    expect(directive(value, "img-src")).toEqual(["'self'", "data:", "https://img.clerk.com"]);
    const frames = directive(value, "frame-src");
    expect(frames).toContain("https://challenges.cloudflare.com");
    expect(frames).toContain("https://accounts.lendloop.example");
    expect(directive(value, "worker-src")).toEqual(["'self'", "blob:"]);
  });

  it("allows inline styles, which Clerk and Next.js inject", () => {
    expect(directive(buildCsp(base).value, "style-src")).toEqual(["'self'", "'unsafe-inline'"]);
  });

  it("changes only the key in report-only mode", () => {
    const enforcing = buildCsp({ ...base, reportOnly: false });
    const reporting = buildCsp({ ...base, reportOnly: true });
    expect(enforcing.key).toBe("Content-Security-Policy");
    expect(reporting.key).toBe("Content-Security-Policy-Report-Only");
    expect(reporting.value).toBe(enforcing.value);
  });

  it("adds no empty entry when an optional host is missing", () => {
    const { value } = buildCsp(base);
    expect(value).not.toMatch(/undefined|null/);
    expect(value).not.toMatch(/;\s*;/);
    expect(value).not.toMatch(/\s{2,}/);
    for (const part of value.split(";")) {
      expect(part.trim().split(/\s+/).length).toBeGreaterThan(1);
    }
    // No accounts host: the frame list is just self, the challenge host and Clerk's protection hosts.
    expect(directive(value, "frame-src")).toEqual([
      "'self'",
      "https://challenges.cloudflare.com",
      "https://*.protect.clerk.com",
    ]);
  });

  it("accepts a bare host or a URL with a path and keeps only the origin", () => {
    const connect = directive(
      buildCsp({
        ...base,
        clerkFrontendApi: "clerk.lendloop.example",
        convexUrl: "https://happy-animal-123.convex.cloud/",
        sentryIngest: "o1.ingest.sentry.io",
      }).value,
      "connect-src",
    );
    expect(connect).toContain("https://clerk.lendloop.example");
    expect(connect).toContain("https://happy-animal-123.convex.cloud");
    expect(connect).toContain("https://o1.ingest.sentry.io");
  });

  it("allows eval only when asked for development", () => {
    const dev = buildCsp({ ...base, development: true }).value;
    expect(directive(dev, "script-src")).toContain("'unsafe-eval'");
    expect(buildCsp(base).value).not.toContain("'unsafe-eval'");
  });
});

describe("cspFromEnv", () => {
  const full = {
    NEXT_PUBLIC_CLERK_FRONTEND_API_URL: "https://clerk.lendloop.example",
    NEXT_PUBLIC_CONVEX_URL: "https://happy-animal-123.convex.cloud",
  };

  it("enforces only when CSP_REPORT_ONLY is exactly \"false\"", () => {
    expect(cspFromEnv({ ...full, CSP_REPORT_ONLY: "false" }).key).toBe("Content-Security-Policy");
  });

  it("is report-only when CSP_REPORT_ONLY is unset, true, empty or anything else", () => {
    for (const value of [undefined, "true", "", "FALSE", "0", "no", " false"]) {
      expect(cspFromEnv({ ...full, CSP_REPORT_ONLY: value }).key).toBe(
        "Content-Security-Policy-Report-Only",
      );
    }
  });

  it("allows eval only when NODE_ENV is development", () => {
    const scriptSrc = (nodeEnv: string | undefined) =>
      directive(cspFromEnv({ ...full, CSP_REPORT_ONLY: "false", NODE_ENV: nodeEnv }).value, "script-src");
    expect(scriptSrc("development")).toContain("'unsafe-eval'");
    expect(scriptSrc("production")).not.toContain("'unsafe-eval'");
    expect(scriptSrc("test")).not.toContain("'unsafe-eval'");
    expect(scriptSrc(undefined)).not.toContain("'unsafe-eval'");
  });

  it("falls back to report-only with local defaults when Clerk or Convex is missing", () => {
    for (const env of [{}, { NEXT_PUBLIC_CONVEX_URL: full.NEXT_PUBLIC_CONVEX_URL }, {
      NEXT_PUBLIC_CLERK_FRONTEND_API_URL: full.NEXT_PUBLIC_CLERK_FRONTEND_API_URL,
    }]) {
      const csp = cspFromEnv(env);
      expect(csp.key).toBe("Content-Security-Policy-Report-Only");
      expect(csp.value).toContain("frame-ancestors 'none'");
    }
    const local = directive(cspFromEnv({}).value, "connect-src");
    expect(local).toContain("https://*.clerk.accounts.dev");
    expect(local).toContain("http://127.0.0.1:3210");
    expect(local).toContain("ws://127.0.0.1:3210");
  });

  it("ignores a value that is not an address instead of throwing", () => {
    const csp = cspFromEnv({ ...full, NEXT_PUBLIC_CONVEX_URL: "not a url ;;" });
    expect(csp.key).toBe("Content-Security-Policy-Report-Only");
    expect(csp.value).not.toContain("not a url");
  });

  it("passes the optional accounts host through", () => {
    const { value } = cspFromEnv({ ...full, CLERK_ACCOUNTS_URL: "https://accounts.lendloop.example" });
    expect(directive(value, "frame-src")).toContain("https://accounts.lendloop.example");
  });

  it("allows the Sentry ingest host taken from the DSN, and only that host", () => {
    const { value } = cspFromEnv({
      ...full,
      NEXT_PUBLIC_SENTRY_DSN: "https://publickey@o1.ingest.sentry.io/2",
    });
    const connect = directive(value, "connect-src");
    expect(connect).toContain("https://o1.ingest.sentry.io");
    expect(connect).not.toContain("publickey");
    expect(connect).not.toContain("sentry.io/2");
  });

  it("keeps the scheme and port of a DSN that is not https", () => {
    const { value } = cspFromEnv({ ...full, NEXT_PUBLIC_SENTRY_DSN: "http://publickey@sentry.example:9000/1" });
    const connect = directive(value, "connect-src");
    expect(connect).toContain("http://sentry.example:9000");
    expect(connect).not.toContain("https://sentry.example:9000");
  });

  it("adds no Sentry host when the DSN is unset or malformed", () => {
    for (const dsn of [undefined, "", "not a dsn"]) {
      const connect = directive(cspFromEnv({ ...full, NEXT_PUBLIC_SENTRY_DSN: dsn }).value, "connect-src");
      expect(connect).not.toContain("sentry");
    }
  });
});

describe("authorizedPartiesFor", () => {
  it("is [APP_URL] when set", () => {
    expect(authorizedPartiesFor("https://lendloop.shafigill.com")).toEqual([
      "https://lendloop.shafigill.com",
    ]);
  });

  it("keeps only the origin of a value with a trailing slash or path", () => {
    expect(authorizedPartiesFor("https://lendloop.shafigill.com/")).toEqual([
      "https://lendloop.shafigill.com",
    ]);
  });

  it("is absent when not set, empty or not an address", () => {
    expect(authorizedPartiesFor(undefined)).toBeUndefined();
    expect(authorizedPartiesFor("")).toBeUndefined();
    expect(authorizedPartiesFor("   ")).toBeUndefined();
    expect(authorizedPartiesFor("localhost:3000")).toBeUndefined();
    expect(authorizedPartiesFor("not a url")).toBeUndefined();
  });
});
