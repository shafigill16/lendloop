# 1. Convex for the backend, Clerk for sign-in

Status: accepted. Date: 2026-12-18.

## Context

LendLoop needs a database with live updates, server-side rules that every request passes through, and
sign-in that does not mean storing passwords. It is built and run by one person on free tiers.

## Decision

Convex holds the data and all business rules, written as TypeScript functions. Clerk handles sign-up
and sign-in and issues tokens that Convex verifies (`convex/auth.config.ts`, audience `convex`). Every
public Convex function is built with a wrapper from `convex/lib/functions.ts` that checks the user, and
for admin functions the role; `convex/architecture.test.ts` fails if one is not.

## Consequences

- Permissions live in one layer, next to the data, and the browser is never trusted.
- Queries update live without extra code, and a mutation is one transaction, which the outbox relies
  on (decision 2).
- The app is tied to two vendors. Moving off either means rewriting the data layer or the sign-in.
- A Clerk production instance needs a domain of its own, so the site runs on one.
- Free tiers set the limits (function calls, monthly active users). They are comfortable for a demo.
