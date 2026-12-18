# 2. An outbox in the database, and signed calls to and from n8n

Status: accepted. Date: 2026-12-18.

## Context

Emails are written and sent by n8n, outside Convex. A Convex mutation cannot make a network call, and a
change must not announce itself if it rolls back, nor go unannounced if it commits. The two systems also
call each other over the public internet.

## Decision

A notification is a row in an `outbox` table, written in the same transaction as the change, together
with a scheduled run that sends it. A failed try is tried again after 1 minute, 5 minutes, 30 minutes
and 2 hours, and the fifth failure ends the row as failed. A sweep every 10 minutes picks up rows that
have waited more than 15 minutes (`convex/outbox.ts`, `convex/crons.ts`).

Every call between Convex and n8n carries an HMAC-SHA256 signature over the timestamp, method, path and
body, with a separate 64-hex secret for each direction and a five-minute clock window
(`convex/lib/signing.ts`). The email goes to Resend with an idempotency key, so a repeated send is one
email.

## Consequences

- No announcement is lost to a rollback or a crash between steps, and none is sent for a change that
  did not happen.
- Delivery is at least once. The idempotency key and the one-record-per-key results make that safe.
- Two secrets, so a leak of one direction does not forge the other. They have to be rotated together
  (`scripts/automation.mjs live-secrets --rotate-signing`).
- A recorded request can be replayed inside the five-minute window. Idempotency bounds the harm.
- A queue service would add a part to run. A table and a schedule need nothing new.
