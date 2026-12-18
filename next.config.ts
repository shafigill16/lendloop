import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { cspFromEnv } from "./lib/csp";

// The content security policy is read from the environment each time the config loads. It is sent
// as report-only until CSP_REPORT_ONLY is unset (or not "true"), which is the live pass's switch.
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
    return [{ source: "/:path*", headers: securityHeaders }];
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
