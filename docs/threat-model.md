# Threat model

What is worth protecting in LendLoop, who might attack it, what stands in the way, and what is left.
It describes the system as it is built, including its limits. Each claim here is backed by code or by
the AWS stack; the file named is where to check it.

## Assets

| Asset | Why it matters | Where it lives |
| --- | --- | --- |
| Members' names and email addresses | Personal data. The privacy page promises what is done with it. | Convex database; Clerk; briefly n8n while an email is written |
| The two signing secrets | Whoever holds them can make Convex send mail through n8n, or make Convex believe n8n's reports | Convex environment; Parameter Store; n8n credentials |
| n8n's encryption key and the Resend key | The key decrypts n8n's stored credentials; the Resend key sends mail from the sending domain | Parameter Store (key); n8n's credential store (Resend key) |
| Clerk's secret key, Convex's deploy key | Can mint sign-in tokens, or push code to production | Vercel's variable screen |
| The reviewer link's code | Signs a visitor in as the demo admin | Vercel's variable screen; given to chosen reviewers |
| The sending domain's reputation and Resend's daily allowance | Spam from a stolen path would burn both | Resend |
| The AWS bill | One small instance has a fixed cost; abuse should not change it | AWS |

## Actors

- **Anonymous visitor.** Can read the home page, the privacy page, and the name and category of
  available listings. Can reach the public webhook paths and n8n's login page.
- **Signed-in member.** Can create listings and requests within the rate limits. Sees other members'
  first names only.
- **Holder of the reviewer link.** A person the operator chose. Becomes the demo admin for a short time.
- **Demo admin.** Can take listings down, mark lenders trusted, send failed emails again and run the
  reminders now. Sees members' whole names, but no email address on any admin screen.
- **Operator.** Runs the deployment. Can read everything stored, change roles from the command line,
  and rotate secrets.
- **Anyone who can reach the server's ports.** Calls the webhook paths with made-up or recorded
  requests.

## Boundaries and what is enforced at each

1. **Browser to Convex.** Every public function is built with a wrapper that checks the signed-in user
   and, for admin functions, the admin role. `convex/architecture.test.ts` fails if a function is
   public without one.
2. **Convex to n8n, and n8n to Convex.** Every call is signed (below).
3. **The internet to the server.** Port 80 and port 443 only, and what Caddy lets through (below).
4. **The site to third parties.** Sentry with personal data off; Clerk for sign-in; Resend for mail.

## The shared reviewer link

The link lets someone who has not signed up look at the admin screens. It is a deliberate hole with
five limits: a code that cannot be guessed, an end date, a one-minute single-use token, a rate limit,
and a demo account that has nothing private in it.

**How it works.** `GET /api/reviewer?code=<code>` (`app/api/reviewer/route.ts`,
`lib/reviewer-link.ts`). If the code matches, the link is on and has not ended, the server asks Clerk
for a sign-in token for the demo account and redirects to `/reviewer/accept`, which redeems it. The
link never changes anyone's role.

**Who holds it.** The operator makes the code and gives the link to the people who should see the
admin screens, one at a time and not in writing that is kept in public. It is not in this repository.
Anyone who has the code can use it until it ends, and it can be forwarded.

**Settings** (all three are Vercel variables and all three must be valid, or the link is off):

- `REVIEWER_LINK_CODE`: 32 or more characters, letters, digits, hyphen and underscore only (hex or
  base64url). Anything else, including a plain base64 code with `+` or `/`, switches the link off.
- `REVIEWER_LINK_EXPIRES`: an ISO 8601 date and time with a zone, at most 90 days ahead. A bare date, a
  time with no zone, a moment that does not exist (30 February, 24:00), or a date further out counts as
  off.
- `REVIEWER_USER_ID`: the Clerk user id of the demo admin account.

**Expiry.** After the end date every request is refused. Nothing needs doing.

**How to revoke it early.** Changing `REVIEWER_LINK_CODE` or unsetting it in Vercel needs a
redeploy of production, and a changed Vercel variable reaches only the next deployment, so until that
deployment is live the old code still works. That is the slow lever. The fast one is the demo account's
role. For a leaked link, in this order: run `operator:revokeAdmin` for the demo account
(`npx convex run operator:revokeAdmin '{"email":"<the demo admin address>"}' --prod`), which takes its
admin powers away at once for every session, because the role is read on every call, so the link fails
at the audit step and the visitor is signed out again; end the demo user's sessions in Clerk; change the code and redeploy
production; run `operator:grantAdmin` again when the new link is issued. A redeploy alone does not end a
session that was already created. After the redeploy expect the identical 404 for the old code.

**What a refusal looks like.** A wrong, missing, expired, switched-off, rate-limited or failed-at-Clerk
request all get the same 404 with no body and the same headers, and the code is compared on every
request, whether the link is on or not, so no answer is quicker than another. The app never logs the
code, the token or the address asked for. The host's own request log may hold the address, query
included, which is why the code expires and can be rotated.

**The token.** It lives 60 seconds and works once. It is in the address of the landing page, which
sends no `Referer` and is never cached.

**The rate limit.** 10 requests a minute per client address, wrong codes included. It is kept in each
serverless instance's memory, so it is best effort: several instances each count on their own, and a
new instance starts at nothing. It slows guessing; the 32-character random code is the real barrier.

**What the audit row proves.** The row (`reviewer.link_used`, at most one a minute per account) is
written from the browser, after sign-in, by an admin-only mutation (`convex/reviewer.ts`). It means the
link was used through the accept page. A holder of the code who skips the page can fetch a token and
redeem it without running the page, and gets a session with no audit row. The server still logs one
fixed line ("a sign-in token was issued") for every token it issues, and everything the demo admin does
as an admin is audited one change at a time. Two reviewers within a minute of each other share one row,
while the server line counts both.

**Clerk may see the code.** When a visitor arrives with a stale session cookie, Clerk's middleware may
forward the full request URL, including the `code` query, to Clerk's handshake endpoint. Clerk is
already a processor of members' sign-in data; the code is not hidden from it.

**The demo account.** It must have signed in once (so it is stored), be an admin, and have no second
factor, or the token cannot sign it in. Making it an admin is a command-line act
(`operator:grantAdmin`), not something the link can do. Its password must be long, random and then
discarded: the link itself needs none. The account's address is visible to every holder of the link, in the
user menu, so a guessable password would be permanent admin access that skips the code, the end date, the
rate limit and revocation. Bot protection and lockout stay on in Clerk.

**What a holder can do while it lasts.** Everything the demo admin can (see Actors). That includes
seeing every member's whole name, listings and loans, taking any listing down, and sending a failed
email again or running the reminders now (up to six times an hour), which can reach real members. It
cannot read an email address, change a role, or call Convex's internal functions. The audit log records
each change an admin makes.

## The public webhook paths and the signature check

The server's one public door is `https://n8n.shafigill.com`, served by Caddy (`deploy/Caddyfile`).

- `/webhook-test` and below: Caddy answers 404. These are n8n's test listeners, for the signed-in
  editor only.
- `/webhook` and below: Caddy lets POST through and answers 405 to any other method. The path match
  ignores case and sees the path after decoding, so odd spellings do not slip past.
- Everything else goes to n8n: its own editor pages, behind its login, and the health path.

The webhook workflows themselves are the gate. Each one rebuilds the signed text (timestamp, method,
path, raw body), computes an HMAC-SHA256 with the secret for that direction, and compares. Missing or
malformed headers, a timestamp more than five minutes from n8n's clock, or a wrong signature get a 401
and nothing else happens. Only after that does n8n answer 202 and go on. The secrets are 64 hex
characters each, one per direction, so a leak of one does not forge the other direction.

The same check protects Convex's three endpoints for n8n (`convex/http.ts`): the body is capped at 16
KiB before anything is read, and a bad signature gets a 401 with a fixed body.

**Residual risks.**

- A recorded, valid request can be replayed within the five-minute window. There is no store of used
  timestamps. What a replay can do is bounded: a replayed notification is one email for Resend (same
  idempotency key), and a replayed report is one record for Convex.
- Callers have no fixed address, so the port cannot be limited to them. The signature is the only gate
  on the webhook paths.
- Anyone can send junk to the paths. A bad signature is refused before any work, but the requests still
  reach one small instance.
- A secret that leaks is replaced by `--rotate-signing` (see [deploy.md](deploy.md)). Until then, whoever
  holds it can make the app send mail.

## The n8n editor

The editor and its login are served from the same address. It is protected by n8n's own login with
two-factor sign-in turned on, and there is no other layer in front of it (no proxy, no access gateway,
see decision record 7). Session cookies are marked secure. A weak or reused owner password, or a lost
second factor, is the risk; the setup-mode steps below cover the dangerous first visit.

n8n's environment variables are blocked from workflow code, the workflows read their secrets from
credentials, and the stored credentials are encrypted with a key that is in Parameter Store.

## Setup mode

The first visitor to a fresh n8n can create its owner account, so until the owner exists the server is
in setup mode: port 443 is open only to the operator's address (a single address, or a block of /24 to
/32 with no host bits set; a wider or mistyped value stops the deploy). Port 80 is open to everyone
because certificate checks and the redirect need it, and it serves nothing else. When the owner account
exists and two-factor sign-in is on, the stack is redeployed without the setup address and 443 opens
to the world. There is no SSH and no inbound port besides 80 and 443; shell access is through Session
Manager only.

The deploy never chooses between the two modes by default: `SETUP_CIDR` must be an address block or the
word `open`, and an unset or empty value stops the synth, so a forgotten variable cannot open the setup
window to the world. Any boot onto an empty data volume (a deploy after a destroy, a restore, a replaced
volume) has no owner yet and needs setup mode again.

## What Sentry may see

Sentry receives error reports and a small share of traces (one in twenty). Personal data is switched
off: no user identity, no cookies, no request or response bodies, no stack-frame variables, no query
data from the database, no email addresses, and no `code` or `token` query parameters. A scrubber
(`lib/sentry-scrub.ts`) runs on every event before it is sent, as a second layer. With
`NEXT_PUBLIC_SENTRY_DSN` unset, nothing is sent. Session replay is not used.

## Backups

- **n8n's data** (its database, its folder, Caddy's certificates) is on a separate encrypted 10 GiB
  volume. Daily snapshots of that volume are kept for 7 days. They survive a stack destroy, and nothing
  expires them once the lifecycle policy is gone, so the teardown list deletes them by hand. The root
  volume is disposable and is not snapshotted.
- **Convex's data** is held by Convex. This project has not set up its own export.
- **The code and the workflows** are in Git. Credentials and secrets are not, and are recreated from
  Parameter Store; the Resend key is pasted in again.
- A restore from a snapshot has not been tested.
- The replacement of the instance, which is meant to keep the data on this volume, has not been run either. The first
  replacement is its first test (the live pass in [deploy.md](deploy.md) rehearses it).

## Other risks, briefly

| Risk | State |
| --- | --- |
| Someone signs up in bulk | Open sign-up is deliberate. Clerk's own sign-up protections and the per-user limits slow it. The daily cap of 80 emails keeps a burst from using Resend's allowance. |
| A script injected into a page | A content security policy is sent, report-only until enforced; it allows inline scripts (no nonces), so it limits where data can go more than what runs. |
| Clerk session leaks from a sibling subdomain | Clerk accepts session tokens issued to the site's own origin only. |
| A lost second factor on n8n | Recovery is through the operator's access to the instance. |
| The AWS account is the single point | Budget alerts at USD 10 and USD 20, a status-check alarm, and the instance role can read only its own parameters (an explicit deny stops the managed Session Manager policy from widening that), one bundle object, and attach one volume. The containers cannot reach the role: the metadata hop limit is 1. |
| Secrets sit under the account's default key | The SecureStrings use `aws/ssm`, which any principal of the account that can call `ssm:GetParameter` can decrypt through. So the role's deny narrows this role only: another principal of the account with that permission can read `/lendloop/n8n/*`. A customer-managed key is the later hardening. |
| Changing the three plain settings | They are String parameters, changed with `aws ssm put-parameter --overwrite` and then `sudo bash /opt/lendloop/provision.sh` on the instance; `--region` must be the region of `infra/ami.json` (see [deploy.md](deploy.md)). |
| Memory on the small instance | The four containers' limits (384m, 1g, 512m, 128m) add up to the instance's whole 2 GiB, and the 1 GB swap file is the cushion. At the first boot, check `docker stats` and the kernel log for out-of-memory kills. |
| A failing deploy check blocks teardown too | Every `cdk` command builds and checks the server bundle first, so `cdk destroy` fails while `deploy/` breaks a rule. Restore `deploy/` and run it again. |
| Images are pinned by tag, not by digest | A moved tag would run with the database password and n8n's encryption key. Digests are a later hardening. |
