import type { NextConfig } from "next";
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

export default nextConfig;
