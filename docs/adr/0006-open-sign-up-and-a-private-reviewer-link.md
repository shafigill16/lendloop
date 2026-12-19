# 6. Open sign-up, and a private link for reviewers

Status: accepted. Date: 2026-12-18.

## Context

A demonstration is only useful if people can try it, so sign-up has to be open. Some of what it shows
(the admin screens, the automation health tab) is only visible to an admin, and an admin must not be
something anyone can become.

## Decision

Anyone can sign up as a member. A separate demo admin account exists, and a private link signs a visitor
in as that account: `GET /api/reviewer?code=...`. It works only while three Vercel variables are valid
(a code of 32 or more URL-safe characters, an end date at most 90 days ahead, the demo account's id),
refuses everything else with one identical 404, issues a sign-in token that lives 60 seconds and works
once, and is limited to 10 requests a minute per address. The link never changes a role; the operator
makes the demo account an admin from the command line.

## Consequences

- Reviewers see the whole product without an account request or a shared password.
- Whoever holds the code can use it until it ends, and it can be forwarded. Revoking it early has two
  levers. Changing the variable needs a redeploy of production, and a redeploy alone does not end a session
  that was already created. For a leak, first run `operator:revokeAdmin` for the demo account, which takes
  its admin powers away at once because the role is read on every call, then end its sessions in Clerk,
  then change the code and redeploy, and run `operator:grantAdmin` again when a new link is issued.
- The rate limit is in memory and best effort; the length of the code is the real barrier.
- The audit entry is written from the browser, so it records use through the accept page only. The
  server also logs one fixed line for each token it issues.
- The details, and what the link can and cannot do, are in the threat model.
