import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { cspFromEnv } from "./lib/csp";

// The content security policy is read from the environment each time the config loads. It is sent
// as report-only unless CSP_REPORT_ONLY is exactly "false", which is the live pass's switch.
const csp = cspFromEnv(process.env);

// Sent with every response.
const securityHeaders = [
  csp,
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
  { key: "X-Frame-Options", value: "DENY" },
];

const nextConfig: NextConfig = {
  /* config options here */
  // Leave out the X-Powered-By header, which names the framework.
  poweredByHeader: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // Where more than one rule sets a header, the LAST rule that matches wins, so the two below
      // come after the global one on purpose (lib/next-config-headers.test.ts pins this). They are
      // here, not only on the route's own response, because Next puts these headers on the
      // response first and adds a header from a route's Response only if the response has none of
      // that name yet: the global Referrer-Policy would otherwise beat the route's.
      //
      // The private reviewer link answers with a redirect that carries a sign-in token.
      {
        source: "/api/reviewer",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // The page that receives that token in its address: it sends no Referer, and nothing of it
      // is stored.
      {
        source: "/reviewer/accept",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Cache-Control", value: "no-store" },
        ],
      },
    ];
  },
};

// Source maps go to Sentry only when SENTRY_AUTH_TOKEN is set (a Vercel variable, never a file), so
// local builds and CI upload nothing. The organisation and project come from SENTRY_ORG and
// SENTRY_PROJECT. No tunnel route: browser reports go straight to Sentry's ingest host, which the
// content security policy allows (lib/csp.ts, taken from NEXT_PUBLIC_SENTRY_DSN).
const authToken = process.env.SENTRY_AUTH_TOKEN || undefined;

export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken,
  sourcemaps: { upload: authToken !== undefined },
  // The build plugin's own usage reports to Sentry are off too.
  telemetry: false,
  silent: !process.env.CI,
});
