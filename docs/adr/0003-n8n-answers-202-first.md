# 3. n8n answers 202 first and reports the result later

Status: accepted. Date: 2026-12-18.

## Context

Convex gives a request to n8n ten seconds. Writing an email, calling Resend (with its own retries) and
reporting back can take longer, and a slow Resend must not make Convex think the notification failed
and send it again.

## Decision

Each webhook workflow checks the signature, answers 202 (or 401), and only then goes on to write and send
the email. When it is done it reports `sent` or `failed` to Convex with a signed call
(`/automation/results`). The outbox marks a row `delivered` when n8n accepts it.

## Consequences

- Convex's request is short and rarely times out, so rows are not retried needlessly.
- "Delivered" means "n8n accepted it", not "the email went". If n8n stops after the 202, the email is
  lost without an error. The app counts emails accepted 15 minutes ago with no report and shows the
  count to admins, and it does not resend them by itself.
- A late report from an earlier try can show a failure after the email was sent again. A send always
  wins over a failure, and a failure never undoes a send.
- This is the most important limit of the design and is listed in the README. A real queue with
  acknowledgements would remove it.
