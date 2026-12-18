# 9. A content security policy that starts report-only

Status: accepted. Date: 2026-12-18.

## Context

A content security policy that is wrong blocks sign-in, which on a first deploy is the only way into the
site. The hosts Clerk, Convex and Sentry need are known from their guides but are only proven in a real
browser against the real site.

## Decision

The policy (`lib/csp.ts`, sent from `next.config.ts`) is sent as `Content-Security-Policy-Report-Only`
unless `CSP_REPORT_ONLY` is exactly `false`. A forgotten or mistyped variable therefore never blocks
anything. The variable is read at build time, so switching to enforcing needs a redeploy. The live pass
checks sign-in under report-only, watching the browser console, then enforces and checks again. If the
Clerk or Convex address is missing, the header is report-only whatever the variable says.

## Consequences

- A first deploy cannot lock people out.
- Report-only has no report address, so violations show only in the browser console. Someone has to
  watch for them.
- Scripts keep `'unsafe-inline'` because Next.js writes inline scripts and the policy does not use
  nonces, so it restricts where data can go more than what runs.
- Moving to nonces and a report address is on the list of what would change for production.
