<p align="center"><img src="public/logo.svg" width="72" alt="LendLoop"></p>

# LendLoop

Borrow what you need. Lend what you don't.

## What it is

LendLoop is a neighbourhood tool-lending board, and a demonstration project built to show engineering
practice: a small product with a real backend, real sign-in, real email, and the operating work around
them (retries, signing, limits, monitoring, a written threat model and deploy guide).

Neighbours list the tools they are happy to lend. Others sign in and ask for a tool on the dates they
need, for up to 30 days. The owner approves or declines each request and marks the tool returned.
Until the first day, either side can still call an approved booking off. Everyone involved gets an
email about each step, and a borrower whose tool is overdue gets a daily reminder for up to 14 days.
Admins have five screens: listings, loans, users, an audit log, and the health of the email automation.

## Live demo

- Site: https://lendloop.shafigill.com (sign-up is open; the privacy page is at `/privacy`)
- Source: https://github.com/shafigill16/lendloop

The demo runs on free tiers and one small server, so it can be slow and it can be taken down at any
time. Demo data may be deleted at any time. Reviewers who want to see the admin screens are given a
private, time-limited link out of band; how that link works, and how it is revoked, is in
[docs/threat-model.md](docs/threat-model.md). The link and its code are not in this repository.

## How it works

- A loan goes `requested`, then `approved`, then `returned`. It can also end `declined` or
  `cancelled`. A request is for at most 30 days, starting no more than 365 days ahead. All dates are
  calendar dates in UTC.
- Each member may add 10 listings an hour and send 20 requests an hour. An admin may ask for the
  reminders to run now 6 times an hour. These limits are counted per user inside Convex.
- Every change that matters queues an email in the same database transaction as the change itself
  (see Reliability). The emails are written and sent by n8n through Resend.
- Overdue reminders go out at 08:00 UTC. A loan is due a reminder while it is 1 to 14 days past its
  last day, and the reminders stop after that.
- At most 80 emails go out in a UTC day (see Known limits). Seed users (the demo neighbours) are never
  emailed.
- The content security policy header is sent as report-only unless `CSP_REPORT_ONLY` is exactly
  `false`. The variable is read at build time, so switching it needs a redeploy. Report-only mode has
  no report address, so a violation shows only in the browser console.

## Architecture

<p align="center">
  <img src="docs/architecture.svg" alt="LendLoop architecture: a browser talks to the Next.js site on Vercel, to Clerk for sign-in and to Convex for live data. Convex holds the database, the business rules and an outbox. The outbox sends signed webhook calls to Caddy and n8n on one AWS instance. n8n reads from and reports to Convex with signed calls and sends email through Resend. The site reports errors to Sentry with no personal data." width="100%">
</p>

| Part | What it does | Where it runs |
| --- | --- | --- |
| Next.js 16 (App Router) | Pages, security headers, the private reviewer route | Vercel (Hobby plan) |
| Convex | Database, all business rules and permission checks, the outbox, scheduled jobs, signed HTTP endpoints for n8n | Convex cloud, production deployment |
| Clerk | Sign-up and sign-in, session tokens that Convex verifies | Clerk production instance |
| n8n 3.5.5 | Three workflows: send a notification, send the overdue reminders, report a failed run | One EC2 t4g.small behind Caddy at n8n.shafigill.com |
| Resend | Delivers the emails from a sending domain under lendloop.shafigill.com | Resend |
| Sentry | Error reports with personal data switched off | Sentry |
| AWS CDK (`infra/`) | The whole AWS side: instance, data volume, snapshots, alarms, budgets | One stack |

Cloudflare holds DNS only: every record is DNS only and nothing is proxied (decision record 7).

Where the code is:

| Path | Holds |
| --- | --- |
| `app/`, `components/`, `lib/` | The site, its security headers (`next.config.ts`, `lib/csp.ts`), the reviewer link (`app/api/reviewer`, `lib/reviewer-link.ts`), Sentry options |
| `convex/` | Schema, queries and mutations, the outbox (`outbox.ts`), n8n's endpoints (`http.ts`, `automation.ts`), signing (`lib/signing.ts`), operator commands (`operator.ts`), demo data (`seed.ts`) |
| `n8n/` | The three exported workflows (`n8n/workflows`), the local Compose file, and tests that run the workflows' code |
| `deploy/` | What runs on the server: Compose file, Caddy rules, first-boot script |
| `infra/` | The CDK stack |
| `scripts/` | Setup and checks: `automation.mjs`, `build-server-bundle.mjs`, `check-n8n-exports.mjs`, `check-deploy.mjs`, `check-docs.mjs` |
| `docs/` | The deploy guide, the threat model, and the decision records in `docs/adr/` |

Every public Convex function is built with a wrapper that checks the signed-in user (and the admin
role for admin functions). `convex/architecture.test.ts` fails if one is not. The browser is never
trusted to enforce anything.

Decision records:

1. [Convex plus Clerk](docs/adr/0001-convex-and-clerk.md)
2. [The outbox and signed calls](docs/adr/0002-outbox-and-signed-calls.md)
3. [n8n answers 202 first](docs/adr/0003-n8n-answers-202-first.md)
4. [n8n on one small instance](docs/adr/0004-n8n-on-one-small-instance.md)
5. [Secrets only in Parameter Store and n8n credentials](docs/adr/0005-secrets-in-parameter-store-and-n8n.md)
6. [Open sign-up with a private reviewer link](docs/adr/0006-open-sign-up-and-a-private-reviewer-link.md)
7. [DNS only, and Caddy rather than a proxy in front](docs/adr/0007-dns-only-and-caddy.md)
8. [n8n data on a separate volume](docs/adr/0008-n8n-data-on-a-separate-volume.md)
9. [A content security policy that starts report-only](docs/adr/0009-csp-starts-report-only.md)

## Run it locally

You need Node.js 22 or newer. Docker is needed only for the email automation.

1. Install the packages: `npm install`
2. Start Convex and leave it running: `npx convex dev`. The first run sets up a local deployment and
   writes `NEXT_PUBLIC_CONVEX_URL` and `CONVEX_DEPLOYMENT` to `.env.local`.
3. Create a Clerk application (a development instance is enough) and add its keys, and the other
   variables listed in `.env.example`, to `.env.local`. That file says where each value comes from.
   `.env.local` is never committed.
4. Tell the Convex deployment which Clerk instance to trust:
   `npx convex env set CLERK_JWT_ISSUER_DOMAIN <the Clerk Frontend API URL>`
5. In a second terminal, start the app: `npm run dev`, then open http://localhost:3000.

Without the next steps the app works fully except that no email is sent: notifications wait in the
outbox until the automation is switched on.

To run the email automation on your own machine:

1. `node scripts/automation.mjs init` makes `n8n/.env` from `n8n/.env.example` with fresh secrets. It
   never overwrites an existing file and never prints a secret.
2. Put your own address in `OPERATOR_EMAIL` in `n8n/.env`.
3. In the `n8n` folder, start it: `docker compose up -d`.
4. `node scripts/automation.mjs n8n` puts the credentials and the three workflows into n8n.
5. Open the n8n editor at http://localhost:5678, open the credential called "Resend API" and paste a
   Resend API key into it. A script never handles that key. Sending real email also needs a sending
   domain verified in Resend.
6. `node scripts/automation.mjs convex` sets the four automation variables on the Convex deployment.
   Do this last: the app starts sending only when all four are set.

## Environment variables

Names only, never values. The templates are `.env.example` and `n8n/.env.example`.

**Vercel (the site).** Set in the project's environment variables. Names that start with `NEXT_PUBLIC_`
are baked into the browser bundle at build time.

| Name | What it does |
| --- | --- |
| `CONVEX_DEPLOY_KEY` | Secret. Lets the build run `npx convex deploy --cmd 'npm run build'` against the production deployment. That command also supplies `NEXT_PUBLIC_CONVEX_URL` to the build. |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk's publishable key for the browser. |
| `CLERK_SECRET_KEY` | Secret. Clerk's server key, used by the middleware and by the reviewer route. |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL`, `NEXT_PUBLIC_CLERK_SIGN_UP_URL` | The app's own sign-in and sign-up paths. |
| `NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL`, `NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL` | Where people land after signing in or up. |
| `NEXT_PUBLIC_CLERK_FRONTEND_API_URL` | Clerk's Frontend API address (on the `clerk` subdomain of the site's host). Lets the content security policy name Clerk. |
| `CLERK_ACCOUNTS_URL` | Optional. Clerk's accounts portal address, when the app sends people there. |
| `APP_URL` | The site's own address. Clerk accepts session tokens issued to this origin only. |
| `CSP_REPORT_ONLY` | Report-only unless exactly `false`. Read at build time. |
| `NEXT_PUBLIC_SENTRY_DSN` | Where error reports go. Unset means nothing is sent. |
| `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN` | Build time only. Source maps are uploaded only when the token is set. The token is a secret. |
| `REVIEWER_LINK_CODE` | Secret. The private link's code: 32 or more characters, letters, digits, hyphen and underscore only (hex or base64url). |
| `REVIEWER_LINK_EXPIRES` | When the link ends: an ISO 8601 date and time with a zone, at most 90 days ahead. A bare date or an impossible date switches the link off. |
| `REVIEWER_USER_ID` | The Clerk user id of the demo admin account the link signs in as. |

A changed or removed Vercel variable reaches only the next deployment, so after changing a reviewer
variable, redeploy production.

**Convex production deployment** (set with `npx convex env set <name> <value> --prod`).

| Name | What it does |
| --- | --- |
| `CLERK_JWT_ISSUER_DOMAIN` | The Clerk Frontend API address whose tokens Convex trusts. |
| `N8N_WEBHOOK_BASE_URL` | Where Convex reaches n8n's webhooks: `https://n8n.shafigill.com/webhook`. Any other value gives 404 answers. |
| `APP_URL` | The site's address, which the emails link to: `https://lendloop.shafigill.com`. Same name as the Vercel variable, a separate setting. |
| `LENDLOOP_TO_N8N_SECRET` | Secret. What Convex signs its requests to n8n with. |
| `N8N_TO_LENDLOOP_SECRET` | Secret. What n8n signs its calls to Convex with. |

The automation counts as configured only when `N8N_WEBHOOK_BASE_URL`, `APP_URL` and both secrets are
set, and each secret must be exactly 64 lowercase hex characters. Otherwise nothing is sent and rows
wait.

**The n8n host** (Parameter Store under `/lendloop/n8n/`; `n8n/.env` on a development machine).

| Name | Stored as | What it does |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | SecureString | The password of n8n's database. |
| `N8N_ENCRYPTION_KEY` | SecureString | The key n8n encrypts its credentials with. It must never change. |
| `N8N_RUNNERS_AUTH_TOKEN` | SecureString | Lets the task runner connect to n8n. |
| `LENDLOOP_TO_N8N_SECRET`, `N8N_TO_LENDLOOP_SECRET` | SecureString | The two signing secrets, the same values as on Convex. |
| `LENDLOOP_API_URL` | String | Where n8n reaches Convex's HTTP routes (the Convex site address). |
| `EMAIL_FROM` | String | The sender of every email, on a domain verified in Resend. |
| `OPERATOR_EMAIL` | String | Where failed-run alerts go. |
| `N8N_WEBHOOK_BASE_URL`, `APP_URL` | only in `n8n/.env` | What the local `convex` command copies onto Convex. |

The Resend API key is not an environment variable anywhere. It is pasted into the "Resend API"
credential in the n8n editor.

**Deploying the AWS stack** (read from the environment, never from a file): `CDK_DEFAULT_ACCOUNT`
(set by the CDK from the AWS profile), `ALARM_EMAIL`, `BUDGET_EMAIL` (defaults to `ALARM_EMAIL`),
`SETUP_CIDR` (required, no default: an address block such as `203.0.113.7/32` for setup mode, or the word
`open` for port 443 open to everyone) and `BUNDLE_PATH` (optional).

## Import the n8n workflows

The workflows are committed as exports in `n8n/workflows`: `error-reporter.json`,
`loan-notification.json` and `overdue-reminders.json`. They hold no secret, no address and no test
data, and `node scripts/check-n8n-exports.mjs` (also run in CI) fails if one does. Three settings that
differ between a PC and production appear as `__LENDLOOP_API_URL__`, `__EMAIL_FROM__` and
`__OPERATOR_EMAIL__`, and are filled in as the workflows are imported.

- On a development machine, `node scripts/automation.mjs n8n` imports them with fixed ids, so the
  workflows and credentials can refer to one another, and publishes them.
- On the server, `deploy/provision.sh` does the same at first boot, with the settings read from
  Parameter Store. The only credential it does not fill in is the Resend key.
- To change a workflow, edit it in the n8n editor, export it, replace the file, and run the check.
  Never commit pinned test data or an instance id.

## Security and data minimisation

- **Permissions** are checked in Convex, in every public function, by wrappers that a test enforces.
- **Calls between Convex and n8n are signed** in both directions with HMAC-SHA256 over the timestamp,
  method, path and body, with a separate 64-hex secret for each direction and a five-minute clock
  window. Convex's three endpoints for n8n (`/automation/overdue`, `/automation/results`,
  `/automation/failures`) read at most 16 KiB and answer a bad signature with a 401 and a fixed body,
  logging only the reason. n8n answers a bad signature with 401 before it does anything else.
- **Members see little of each other.** Other signed-in members see a first name and nothing more. The
  owner and borrower on a loan see each other's first name and the loan. No admin screen shows an email
  address. Signed-out visitors see the name and category of available listings.
- **n8n receives the minimum for each email**: the recipient's first name and address, the tool's name,
  and a link. The list of overdue loans holds borrowers' addresses, so it is never cached. A request to
  n8n does not follow redirects.
- **Text that comes back from outside** (error messages from n8n) has addresses replaced by `[email]`
  and is cut to 500 characters before it is stored.
- **n8n on the server keeps little.** Runs that went well are not stored. Failed ones are kept for a
  week.
- **Demo neighbours** use example.com addresses, are never emailed, and are marked as seed data.
- **Sentry** has personal data switched off: no user identity, cookies, request bodies, stack-frame
  variables, email addresses, or code and token parameters. With no DSN set, nothing is sent.
- **Headers**: a content security policy (see How it works), HSTS, `X-Frame-Options: DENY`,
  `nosniff`, and a restrictive permissions policy. The reviewer route and its landing page send
  `Referrer-Policy: no-referrer` and are never cached.
- **Secrets** are in Parameter Store, n8n credentials, and the variable screens of Convex and Vercel.
  None is in the repository: CI runs a secret scan, and `scripts/check-docs.mjs` rejects key shapes,
  64-hex runs and non-example email addresses in the documents.
- **The server** has no SSH and no inbound port but 80 and 443. Shell access is through Session
  Manager only. The n8n editor sits behind n8n's own login with two-factor sign-in.
- The full list of assets, actors and residual risks is in [docs/threat-model.md](docs/threat-model.md).

## Reliability

<p align="center">
  <img src="docs/reliability.svg" alt="How a notification is sent and reported, in five steps. One: the Convex mutation writes the change and the outbox row in one transaction. Two: the outbox sends a signed POST to n8n, with a 10 second limit. Three: n8n answers 202 accepted, or 401 if the signature is wrong. Four: n8n sends the email through Resend with an idempotency key. Five: n8n sends a signed report back to Convex, sent or failed. A failed try is retried after 1 minute, 5 minutes, 30 minutes and 2 hours." width="100%">
</p>

- **Outbox.** A notification is a database row written in the same transaction as the change it
  reports: a change that rolls back never announces itself, and one that commits always does.
- **Retries from Convex.** A try that fails (no 2xx, a timeout, a network error) is tried again after 1
  minute, 5 minutes, 30 minutes and 2 hours. The fifth failure ends the row as failed, and an admin
  can send it again from the Automation tab.
- **Sweep.** Every 10 minutes a job puts back in the queue any row that has been waiting more than 15
  minutes (up to 50 a run). That covers rows queued before the automation was switched on and tries
  that were lost.
- **Idempotency.** The email goes to Resend with an `Idempotency-Key`: the event id (with a retry
  number when an admin sends it again), or for a reminder the loan and the day. Sending the same
  event twice is one email. The result report is also one record per key, and a send replaces an
  earlier failure but a failure never undoes a send.
- **n8n retries.** Each call n8n makes to Resend or to Convex is tried up to 3 times, 2 seconds apart.
- **The cap.** At most 80 emails a day (UTC), counted once per event however many tries it takes. Past
  the cap a row is set aside as skipped, and an admin can send it again once there is room.
- **Pause.** The operator can hold all notifications (`operator:pauseNotifications`) and release them
  (`operator:resumeNotifications`).
- **Reconciliation.** n8n answers 202 first and reports the result afterwards, so "delivered" in the
  outbox means "n8n accepted it". The Automation tab counts emails that were accepted at least 15
  minutes ago and have had no report, which is how an email n8n took and lost shows up, and lists
  failed emails and failed workflow runs. A workflow that fails reports itself through the error
  workflow, which also emails the operator.

## Testing

```
npm test             # Vitest: Convex functions, the site, the scripts and the workflow code
npm run typecheck
npm run lint
npm run check:n8n    # the committed workflows hold no secret or test data
npm run check:docs   # the documents hold no secret, key shape or personal address
npm run check:deploy # the server files (compose, Caddy, boot script) follow their rules
```

The Convex tests use convex-test, so they need no deployment and no Clerk keys. The workflows' code
steps are run in tests against fixed signing vectors. The AWS stack has its own tests in `infra/`
(`npm test` there), which build the template in memory and need no AWS credentials. CI runs all of
these on every push and pull request, with the clock set to a UTC+5 time zone so code that reads the
machine's date fails there as it would on such a machine, plus a secret scan.

## Deploying

The step-by-step guide, with the cost and the teardown list, is [docs/deploy.md](docs/deploy.md). In
short:

- **The site** deploys from Git to Vercel with the build command
  `npx convex deploy --cmd 'npm run build'`, which also pushes the Convex functions.
- **Sign-in** is a Clerk production instance on the site's own domain.
- **The AWS side** is one CDK stack in `infra/`. `scripts/build-server-bundle.mjs` assembles what the
  instance runs from `deploy/` and `n8n/workflows`, after `scripts/check-deploy.mjs` has checked it.
  A change to the bundle replaces the instance; the data lives on a separate volume and is designed to
  carry over (the first replacement is that path's first test).
- **Secrets** are generated by `node scripts/automation.mjs live-secrets`, which prints names only.
- **Cost** is about USD 18 to 20 a month for the instance, its address and disks, with budget alerts
  at USD 10 and USD 20. Everything else runs on free tiers.

## Known limits

- **Retry inside a batch protects only the first item.** The reminders workflow sends one email per
  overdue loan from a batch, and n8n's retry setting on that step protects only the first item. A
  temporary failure on a later one is reported as failed instead of being retried straight away. The
  loan is still due, so the next run (the next day's, or an admin's "run reminders now") tries it
  again, and the idempotency key stops a second email if the first did go out. The notification
  workflow handles one email per call and is not affected.
- **The 202 window.** n8n accepts a request and reports the result later. If n8n or its server stops in
  between, the outbox says "delivered" while no email goes out. The app flags such emails once they are
  15 minutes without a report, but it does not resend them by itself, because a second real email is
  worse than a late one.
- **A stale report can arrive late.** A failure report from an earlier try can arrive after an admin
  has already sent the email again, and shows the email as failed until the new try reports.
- **The daily cap is soft.** A notification is counted when it is first taken for sending, a reminder
  when its result comes back, so a burst can pass 80 by a few. It also counts emails that later fail.
  Resend's free plan allows 100 emails a day for the whole team, shared with any other domain on the
  same team, and that limit is the hard one.
- **Reminders end after 14 days.** A loan more than 14 days overdue gets no more reminders. It stays
  overdue on screen.
- **The reviewer link's rate limit is best effort.** It lives in each serverless instance's memory (10
  requests a minute per client address). The 32-character random code is the real barrier.
- **Revoking the reviewer link by changing its code needs a redeploy.** A changed Vercel variable reaches
  the next deployment only, and a redeploy does not end a session that already exists. For a leak, first run
  `npx convex run operator:revokeAdmin '{"email":"<the demo admin address>"}' --prod`, which takes the demo
  account's admin powers away at once (the role is read on every call), then end its sessions in Clerk,
  change the code and redeploy, and run `operator:grantAdmin` again when a new link is issued.
- **The reviewer link's audit row proves less than it seems.** See the threat model.
- **Vercel's Hobby plan** is for personal, non-commercial use. This is a demonstration project; if it
  ever took money or ran as a business it would need a paid plan.
- **Seed clean-up.** `seed:clear` also deletes a real member's loan on a demo listing, since the loan
  would otherwise point at nothing.
- **One server.** n8n runs on one instance. While it is being replaced (after a bundle change)
  notifications wait and are retried; a long outage ends rows as failed after about two and a half
  hours.
- **The content security policy** allows inline scripts, because the site does not use nonces.

## What I'd change for production

- Replace the 202-then-report hand-off with a queue that has acknowledgements, or call the email
  provider from the backend directly, so "delivered" means delivered and no report can be lost.
- Run n8n with a managed database and more than one instance, or retire it for the three jobs it does,
  and rehearse restoring from a snapshot.
- Keep logical database dumps off the instance as well as volume snapshots.
- Move the reviewer link's rate limit and the daily cap into a shared store, and write the link's audit
  row on the server instead of from the browser.
- Use nonces to drop inline scripts from the content security policy, give it a report address, and
  enforce it from the start.
- Put a web application firewall in front of the public webhook paths, and add replay protection (a
  nonce store) to the signatures instead of relying on the five-minute window and idempotency.
- Use a paid Vercel plan and a dedicated Resend sending plan, and send alerts for the email backlog and
  the "no report" count instead of leaving them on an admin screen.
- Give members a way to delete their own account and data.
- Load-test the outbox and the sweep, and add end-to-end tests of the live sign-in and email path.
