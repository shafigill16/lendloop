# Deploy guide

How LendLoop was put live, in the order that works, what it costs, how to rotate its secrets, and how
to take all of it down. It names no account and holds no value: anything in angle brackets is yours to
fill in, and every secret is pasted by you into the service's own screen, never into a file, a chat or
a command line.

Where things run: the site on Vercel, the database and functions on Convex, sign-in on Clerk, email
delivery on Resend, error reports on Sentry, the automation (n8n) on one EC2 instance, and DNS on
Cloudflare with every record DNS only. The files for the server are `deploy/`, the stack is `infra/`,
and the setup scripts are `scripts/automation.mjs`, `scripts/build-server-bundle.mjs` and
`scripts/check-deploy.mjs`.

## Commands on Windows

The commands here are written for Windows PowerShell with the AWS CLI and Node installed. A few things
differ from a Linux shell:

- Put `--profile <p>` on every `aws` and every `cdk` command (or set `$env:AWS_PROFILE` first). Set an
  environment variable for one session with `$env:NAME = "value"`.
- Run `npm ci` in `infra/` once, before the first `cdk` command, and run every `cdk` command from
  `infra/`, bootstrap included.
- Use `curl.exe`, not `curl`: in Windows PowerShell `curl` is an alias for another command with other
  options.
- In Windows PowerShell 5.1 the inner double quotes of a single-quoted JSON argument are stripped before a
  program sees them. Write the `npx convex run ... '{"email":"..."}'` commands as
  `'{\"email\":\"<address>\"}'`, or run them from Git Bash (PowerShell 7 needs no change).
- Git Bash rewrites an argument that starts with a slash into a Windows path, which breaks Parameter
  Store names such as `/lendloop/n8n/<NAME>`. Use PowerShell for them, or set `MSYS_NO_PATHCONV=1` first.

## The order of work

Each step needs the ones before it. Steps 2 to 6 are in other services' dashboards and can run in
parallel. Steps 7 and 8 are the AWS side.

**1. AWS account.** Select the AWS profile and set its region to `us-east-1`. From `infra/`, after
`npm ci`, run `npx cdk bootstrap aws://<account-id>/us-east-1 --profile <p>` once. Note your current
public address, which setup mode (step 7) needs. The cost allocation tag `Project` is activated after
the first deploy (step 7.3), because Billing lists a tag only once a resource carries it.

**2. Clerk (production).** Create a production instance for the site's domain as a secondary
application, so its API is on the `clerk` subdomain of the site's host. Add the DNS records it shows
(DNS only), wait for the domain, the accounts portal and the email domain to verify and for the
certificates to issue. Check the protections (bot protection on, disposable email addresses blocked).
Turn on the Convex integration. Create the demo admin account. Production asks for a password: make it
long and random (a password manager's longest setting), then discard it and keep it out of the
repository. The reviewer link signs in without one and nobody should ever need it. Keep bot protection
and lockout on. The account's address is shown to anyone who holds the link, in the user menu, so a
password that could be guessed would be permanent admin access that skips the link's code, end date,
rate limit and revocation. Create the secret key yourself and keep it for step 4.

**3. Convex (production).** Create the project and its production deployment. Set the issuer:
`npx convex env set CLERK_JWT_ISSUER_DOMAIN <Clerk Frontend API URL> --prod`. Generate a Production
deploy key (with the `deployment:deploy` permission) and keep it for step 4.

**4. Vercel.** Import the repository, add the domain, and set the build command to
`npx convex deploy --cmd 'npm run build'`. Paste the variables listed under "Vercel" in the README's
environment table: Clerk's two keys and its Frontend API address, the Convex deploy key, `APP_URL`, and
the Sentry values from step 5. Leave the three reviewer variables for step 9 and `CSP_REPORT_ONLY` unset
(report-only).
Check that Deployment Protection leaves the production domain open. Add the DNS record Vercel shows
for the site (DNS only).

**5. Sentry.** Create the project and copy its DSN. Create an auth token yourself for source maps.

**6. Google sign-in (optional).** Create a Google Cloud OAuth client (web application, External consent
screen) with the redirect address exactly as Clerk shows it, publish it, and paste it into Clerk. A
published app needs a privacy policy address: use `/privacy` on the site once it is live. If this is not
done in time, leave Google sign-in off.

**6a. Resend.** Create the account. Add a sending domain under the site's host (a subdomain of
`lendloop.shafigill.com`) and put the DNS records Resend shows into Cloudflare, DNS only. Wait until Resend
shows the domain verified. Create a send-only API key and keep it: you paste it into n8n at step 8.2,
never into a file, a chat or a command line. The sender you give step 7.1 must be an address on that
verified domain.

**7. Secrets and the stack.**

Before the first deploy, from `infra/`, with the profile selected:
`aws ec2 describe-instance-type-offerings --location-type availability-zone --filters Name=instance-type,Values=t4g.small --region us-east-1 --profile <p>`.
The stack uses zone `us-east-1a`, and the zone letters map to different physical zones in each account,
so check that `us-east-1a` is in the answer. A refusal at deploy would be loud and harmless, and this
removes the doubt first.

1. Generate the secrets and the settings and write them to Parameter Store, and the two signing secrets
   to the Convex production deployment:
   `node scripts/automation.mjs live-secrets --profile <p> --region us-east-1 --operator-email <address>
   --email-from <sender> --convex-site-url <the deployment's .convex.site address>`.
   It prints names only, refuses to overwrite a parameter that exists (the n8n encryption key must never
   change), and never handles the Resend key.
2. Deploy the stack in setup mode, with your public address as `SETUP_CIDR` (one address such as
   `203.0.113.7/32`, or a block of /24 to /32): from `infra/`, set `ALARM_EMAIL`, `BUDGET_EMAIL` and
   `SETUP_CIDR`, then `npx cdk deploy --profile <p>`. `SETUP_CIDR` has no default: the deploy refuses to
   start unless it is an address block or the word `open`, so setup mode is never on or off by
   accident. The app builds the server bundle first and refuses to continue if `deploy/` breaks a rule.
   `CDK_DEFAULT_ACCOUNT` comes from the profile.
3. Confirm the alarm email subscription (it needs a click). In Billing, activate the cost allocation tag
   `Project` if it is listed; if it is not, wait about a day after this deploy and do it then. The
   budgets filter on it and see spend only from the day after it is activated, so check at that point
   that they accept the `user:Project` filter.
4. In Cloudflare add the `n8n` A record, DNS only, pointing at the stack's `ElasticIp` output, straight
   after the deploy. Caddy asks for its certificate when it starts, not on the first request, and tries
   again with growing waits. If the site still shows a certificate error ten minutes after the name
   resolves, restart Caddy from a Session Manager shell:
   `sudo docker compose -f /opt/lendloop/docker-compose.yml restart caddy`.

**8. n8n.** The first visit must be yours.

1. Open `https://n8n.shafigill.com` from the setup address, create the owner account, and turn on
   two-factor sign-in.
2. Open the credential called "Resend API" and paste the Resend key into it.
3. Redeploy the stack with `SETUP_CIDR` set to `open`. Port 443 opens to the world, because Convex's
   calls come from changing addresses and the signature check is the gate. Every later deploy also sets
   `SETUP_CIDR=open`, as long as the data volume holds the n8n owner account.
4. Run the health check (below). At this step only its first two bullets apply: the third needs the
   Convex settings of step 8.5 and an admin from step 9.
5. Last, set the two settings that switch the link on:
   `npx convex env set N8N_WEBHOOK_BASE_URL https://n8n.shafigill.com/webhook --prod` and
   `npx convex env set APP_URL https://lendloop.shafigill.com --prod`. Any other value for the first one
   gives 404 answers that Convex retries for hours. The automation counts as configured only when all
   four settings exist, so nothing is sent before n8n answers. Rows queued earlier are sent by the
   sweep, which runs every 10 minutes and takes rows that have waited more than 15.

**9. Demo admin and demo data.** Sign in once as the demo admin through the normal sign-in page, so the
account is stored. Then:

```
npx convex run operator:grantAdmin '{"email":"<the demo admin address>"}' --prod
npx convex run seed:demo --prod
```

`seed:demo` is safe to run twice. The demo neighbours use example.com addresses and are never emailed.
`seed:clear` removes them (it also deletes a real member's loan on a demo listing). Then set the three
reviewer variables in Vercel, here and not earlier (a new code, an end date at most 90 days ahead, and
the demo account's Clerk user id), and redeploy production. The link should go live only once the demo
account is an admin. The demo account must be admin and have no second factor.

**10. Live pass.** In a real browser, with real email:

- Sign up with a real address. A request makes the owner's email arrive and shows on the loan's
  timeline. Approve, decline and call off each send the right email.
- Send a request to the n8n webhook with a bad signature: it gets 401.
- Stop n8n on the instance (Session Manager), make a request, start n8n again: the email goes out.
- The Automation tab shows the link healthy.
- The reviewer link signs in as the demo admin once; a second use of the same token fails; a wrong or
  expired code gets the 404; the audit log shows the use. Check the real redirect and the landing page
  with `curl.exe -i` for `Referrer-Policy` and `Cache-Control`.
- Revoke it: run `operator:revokeAdmin` for the demo account (see "If the reviewer link leaks"). The link
  then fails at the audit step, the visitor is signed out again and the page ends on not-found. Run
  `operator:grantAdmin` again afterwards.
- A test error reaches Sentry with no address in it.
- Sign-in works under the report-only policy (watch the browser console for violations). Look in
  particular for blocked requests to Clerk's telemetry host: if one shows, add that host to
  `connect-src` in `lib/csp.ts`, and only then. Then set `CSP_REPORT_ONLY` to `false`, redeploy, and
  check sign-in again.
- Rehearse one replacement of the instance, once n8n is set up. Replacement has not been run before this,
  so this is its first test. Change a comment in `deploy/provision.sh`, deploy (with `SETUP_CIDR=open`),
  run the health check, sign in to n8n as the owner, and confirm the three workflows and the Resend API
  credential are still there.
- Rehearse the teardown list on paper. Do not run it.

## Health check after every deploy

A failed attach of the data volume is invisible to CloudFormation, so a successful `cdk deploy` proves
nothing about the instance. After every deploy that replaces it (any change to `deploy/`, the workflows,
the boot script or the pinned image):

- `curl.exe -i https://n8n.shafigill.com/healthz` answers 200. (In setup mode, run it from the setup
  address.)
- A POST to `/webhook/lendloop-loan-event` with no signature answers 401, a GET to it answers 405, and
  `/webhook-test/x` answers 404.
- The admin Automation tab shows the link configured and healthy.
- If n8n does not answer, open a Session Manager shell and read the boot output
  (`/var/log/cloud-init-output.log`). The first start on a small instance runs all of n8n's database
  migrations and takes minutes.
- At the first boot, also run `sudo docker stats --no-stream` and check `sudo dmesg` for out-of-memory
  kills. The four memory limits in `deploy/docker-compose.yml` (384m, 1g, 512m, 128m) add up to the
  instance's whole 2 GiB, so the 1 GB swap file is the cushion; a kill or constant swapping means a limit
  is wrong.
- After the deploy, check what the instance really got:
  `aws ec2 describe-instances --instance-ids <id> --query "Reservations[].Instances[].MetadataOptions" --profile <p> --region us-east-1`
  shows `HttpPutResponseHopLimit` 1 and `HttpTokens` required. The hop limit of 1 is what keeps the
  containers from reaching the instance role's credentials.

## On the instance

Shell access is Session Manager only. A few things to know there:

- The boot log is `/var/log/cloud-init-output.log`.
- Compose lives in `/opt/lendloop`: run `docker compose` from there (with `sudo`), or give the file with
  `-f /opt/lendloop/docker-compose.yml`.
- To stop n8n, `sudo docker compose stop n8n`; to start it again, `sudo docker compose start n8n`.
- A workflow that has been published goes live within about 15 seconds, with no restart.
- If the first boot failed and you have fixed the cause, run `sudo bash /opt/lendloop/provision.sh`
  again. It is safe to run twice.
- If the boot log says `not formatting it` about the data volume, the script found a signature, a
  partition or a mount on a disk that it would have had to format, and it stops on purpose: that volume
  may hold the n8n database. Look first, with `sudo lsblk` and with `sudo wipefs --no-act` followed by
  the device that the message names, and do not force a format.

## Changing what runs on the server

The instance is replaced, not patched, whenever the server bundle or the boot script changes. The data
is on a separate volume and is designed to carry over: the new instance attaches it at boot, retrying
while the old instance is terminated. That path has not run yet, so the first replacement is its first
test (step 10 rehearses it). Expect a few minutes in which notifications wait and are retried. After
every replacement, run the health check. A new machine image
(`npm run pin-ami -- --profile <p> --region us-east-1` in `infra/`, then a deploy) replaces the instance
the same way.

The container images are pinned by tag (`deploy/docker-compose.yml`), not by digest, and `check-deploy`
holds the tags to the ones this repository was tested with. A tag that moved at the registry would be
pulled at the next boot and run with the database password and n8n's encryption key; pinning digests is a
later hardening.

Any boot onto an empty data volume (a deploy after `cdk destroy`, a restore, a replaced volume) has no n8n
owner yet, so it needs setup mode again: deploy with `SETUP_CIDR` set to your address block, create the
owner, then deploy again with `SETUP_CIDR=open`.

## Cost

About USD 18 to 20 a month for the instance, its address and its disks, plus a small amount for the
data volume and its snapshots. Everything else (Vercel, Convex, Clerk, Resend, Sentry, Cloudflare) runs
on free tiers. Budget alerts go to the budget address at USD 10 and USD 20, filtered by the tag
`Project=lendloop`; the second also has a forecast alert, which AWS Budgets can send only after about five
weeks of usage. A status-check alarm emails the alarm
address. There is no NAT gateway, load balancer or managed database.

Free-tier limits that matter: Resend's free plan allows 100 emails a day for the whole team, shared
with any other domain on it (the app's own cap is 80). Vercel's Hobby plan is for personal,
non-commercial use.

## Rotating secrets

**The two signing secrets.** Run `node scripts/automation.mjs live-secrets --profile <p> --region
us-east-1 --rotate-signing`. It makes both again and replaces them in Parameter Store and on the Convex
production deployment (the one n8n signs with first, so Convex accepts n8n's calls before it sends its
own), and changes nothing else. n8n still holds the old ones. In a Session Manager shell on the
instance run `sudo bash /opt/lendloop/provision.sh`, which puts the new ones into n8n's credentials.
Until then the two refuse each other's calls and Convex retries, so do this straight away: a row ends as
failed after about two and a half hours of retries.

**The reviewer link.** Make a new code (32 or more characters of letters and digits, for example
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`), set a new end date, put both
in Vercel, and redeploy production. The old code stops working only once that deployment is live. To
switch the link off, unset the variable and redeploy.

**If the reviewer link leaks.** Do these in this order:

1. `npx convex run operator:revokeAdmin '{"email":"<the demo admin address>"}' --prod`. It takes the demo
   account's admin powers away at once, for every session, because the role is read on every call. The
   link then fails at the audit step, the visitor is signed out again and sees the not-found page.
2. End the demo user's sessions in Clerk.
3. Change the code and redeploy production. A redeploy alone does not end a session that was already
   created, which is why steps 1 and 2 come first.
4. When the new link is issued, run `operator:grantAdmin` again for the demo account.

**The three plain settings.** `LENDLOOP_API_URL`, `EMAIL_FROM` and `OPERATOR_EMAIL` are String
parameters. To change one, put the new text over it from a file:
`aws ssm put-parameter --name /lendloop/n8n/<NAME> --overwrite --type String --value file://<path> --profile <p> --region us-east-1`,
then run `sudo bash /opt/lendloop/provision.sh` on the instance, which imports the workflows again with the
new text. `--region` must be the region of `infra/ami.json` (the instance reads Parameter Store in the
region of its stack). In Git Bash set `MSYS_NO_PATHCONV=1` first, or use PowerShell.

**Others.** The n8n encryption key must not change: n8n could not read its credentials afterwards.
Replace the Resend key by pasting a new one into the credential. Clerk's and Convex's keys are replaced
on their own screens and then in Vercel, followed by a redeploy.

## Teardown

One command destroys the stack; the rest is leftovers it does not remove. Do them in this order.

1. From `infra/`, with the same environment variables as a deploy (`SETUP_CIDR=open` will do):
   `npx cdk destroy --profile <p>`. Every `cdk` command, destroy included, first builds and checks the
   server bundle, so a failing `check-deploy` blocks the teardown too: restore `deploy/` (from Git) and run
   it again. This removes the instance, its address, the data volume, the alarm and the budgets.
2. Delete the data volume's snapshots by hand. They survive a destroy and nothing expires them once the
   lifecycle policy is gone. They carry the tag `Project=lendloop`:
   `aws ec2 describe-snapshots --owner-ids self --filters Name=tag:Project,Values=lendloop`, then
   `aws ec2 delete-snapshot --snapshot-id <id>` for each.
3. Delete the parameters under `/lendloop/n8n/`: `POSTGRES_PASSWORD`, `N8N_ENCRYPTION_KEY`,
   `N8N_RUNNERS_AUTH_TOKEN`, `LENDLOOP_TO_N8N_SECRET`, `N8N_TO_LENDLOOP_SECRET`, `LENDLOOP_API_URL`,
   `EMAIL_FROM` and `OPERATOR_EMAIL` (`aws ssm delete-parameter --name /lendloop/n8n/<NAME>`, with the
   profile and region, and the Git Bash note above).
4. Confirm no unattached volumes and no Elastic IPs remain in `us-east-1`.
5. Delete the CDK bootstrap stack (`CDKToolkit`) and empty its asset bucket first, including old
   versions; if the bucket or the image repository is kept when the stack goes, delete it by hand.
6. Delete the Cloudflare records: the `n8n` A record, the site's CNAME, Clerk's CNAMEs and Resend's
   records.
7. Delete the local `infra/cdk.out`.
8. Check next month's bill.

The Vercel project, the Convex project, the Clerk instance and the Sentry project are deleted in their
own dashboards.
