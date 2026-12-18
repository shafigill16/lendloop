// The content security policy header, and the trusted origin list for Clerk's session check.
//
// The hosts Clerk needs come from Clerk's own guide to content security policy headers (Frontend
// API host, Cloudflare's challenge host, Clerk's abuse and fraud protection hosts, img.clerk.com,
// blob: workers, inline styles). Scripts keep 'unsafe-inline' because Next.js writes inline
// scripts and this policy does not use nonces; 'unsafe-eval' is only ever added for `next dev`.

import { sentryIngestOrigin } from "./sentry-dsn";

export type CspOptions = {
  /** Clerk Frontend API: a URL or a bare host, e.g. https://clerk.lendloop.shafigill.com */
  clerkFrontendApi: string;
  /** Clerk accounts portal, only needed when the app sends people to it. */
  clerkAccountsHost?: string;
  /** The Convex deployment URL the browser connects to. */
  convexUrl: string;
  /** The Sentry ingest host, set by the error reporting task. */
  sentryIngest?: string;
  /** Report-only sends the same policy under the report-only header name, enforcing nothing. */
  reportOnly: boolean;
  /** `next dev` only: lets React's development build evaluate code. Never set it in production. */
  development?: boolean;
};

const CHALLENGE_HOST = "https://challenges.cloudflare.com";
const CLERK_PROTECT_HOSTS = "https://*.protect.clerk.com";
const CLERK_IMAGES = "https://img.clerk.com";

// What `next dev` uses when the Clerk or Convex value is missing (the local Convex backend, any
// Clerk development instance).
const LOCAL_CLERK_FRONTEND_API = "https://*.clerk.accounts.dev";
const LOCAL_CONVEX_URL = "http://127.0.0.1:3210";

// Reduces a URL or a bare host to its origin ("https://host[:port]"). Anything that is not an
// http(s) address gives undefined, so a bad value drops out instead of leaking into the header.
function toOrigin(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    if (!url.hostname || /[\s;,']/.test(url.hostname)) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

// The websocket twin of an http(s) origin: https gives wss, http gives ws, same host and port.
function websocketTwin(origin: string): string {
  return origin.replace(/^http/, "ws");
}

function directive(name: string, sources: Array<string | undefined>): string {
  const kept = sources.filter((s): s is string => Boolean(s));
  return [name, ...Array.from(new Set(kept))].join(" ");
}

export function buildCsp(opts: CspOptions): { key: string; value: string } {
  const clerk = toOrigin(opts.clerkFrontendApi);
  const accounts = toOrigin(opts.clerkAccountsHost);
  const convex = toOrigin(opts.convexUrl);
  const sentry = toOrigin(opts.sentryIngest);

  const value = [
    directive("default-src", ["'self'"]),
    directive("script-src", [
      "'self'",
      "'unsafe-inline'",
      opts.development ? "'unsafe-eval'" : undefined,
      clerk,
      CHALLENGE_HOST,
      CLERK_PROTECT_HOSTS,
    ]),
    directive("style-src", ["'self'", "'unsafe-inline'"]),
    directive("connect-src", [
      "'self'",
      convex,
      convex ? websocketTwin(convex) : undefined,
      clerk,
      // Clerk's abuse and fraud protection hosts are served on ports other than 443.
      `${CLERK_PROTECT_HOSTS}:*`,
      sentry,
    ]),
    directive("img-src", ["'self'", "data:", CLERK_IMAGES]),
    directive("frame-src", ["'self'", CHALLENGE_HOST, CLERK_PROTECT_HOSTS, accounts]),
    directive("worker-src", ["'self'", "blob:"]),
    directive("frame-ancestors", ["'none'"]),
    directive("object-src", ["'none'"]),
    directive("base-uri", ["'self'"]),
    directive("form-action", ["'self'"]),
  ].join("; ");

  return {
    key: opts.reportOnly ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy",
    value,
  };
}

// Builds the header from the environment next.config.ts runs in. It enforces only when
// CSP_REPORT_ONLY is exactly "false"; unset, or anything else, sends it report-only, so a forgotten
// variable can never block sign-in on a first deploy. With the Clerk or the Convex value missing (or
// not an address) it is report-only too, with local defaults.
export function cspFromEnv(env: Record<string, string | undefined>): { key: string; value: string } {
  const clerk = toOrigin(env.NEXT_PUBLIC_CLERK_FRONTEND_API_URL);
  const convex = toOrigin(env.NEXT_PUBLIC_CONVEX_URL);
  const complete = clerk !== undefined && convex !== undefined;
  return buildCsp({
    clerkFrontendApi: clerk ?? LOCAL_CLERK_FRONTEND_API,
    clerkAccountsHost: env.CLERK_ACCOUNTS_URL,
    convexUrl: convex ?? LOCAL_CONVEX_URL,
    sentryIngest: sentryIngestOrigin(env.NEXT_PUBLIC_SENTRY_DSN),
    reportOnly: !complete || env.CSP_REPORT_ONLY !== "false",
    development: env.NODE_ENV === "development",
  });
}

// The origins Clerk accepts a session from (its `authorizedParties` option): the app's own
// address, when APP_URL is set to one. Absent otherwise, which leaves Clerk's default check.
export function authorizedPartiesFor(appUrl: string | undefined): string[] | undefined {
  const trimmed = appUrl?.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return undefined;
  const origin = toOrigin(trimmed);
  return origin ? [origin] : undefined;
}
