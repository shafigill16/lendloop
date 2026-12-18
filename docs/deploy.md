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

## The order of work

Each step needs the ones before it. Steps 2 to 6 are in other services' dashboards and can run in
parallel. Steps 7 and 8 are the AWS side.

**1. AWS account.** Select the AWS profile and set its region to `us-east-1`. Run
`npx cdk bootstrap aws://<account-id>/us-east-1` once. In the Billing console, activate the cost
allocation tag `Project`: the budgets filter on it and see spend only from about a day after it is
activated. Note your current public address, which setup mode (step 7) needs.

**2. Clerk (production).** Create a production instance for the site's domain as a secondary
application, so its API is on the `clerk` subdomain of the site's host. Add the DNS records it shows
(DNS only), wait for the domain, the accounts portal and the email domain to verify and for the
certificates to issue. Check the protections (bot protection on, disposable email addresses blocked).
Turn on the Convex integration. Create the demo admin account (production asks for a password: make
one that is used nowhere else, and keep it out of the repository). Create the secret key yourself and keep it for step 4.

**3. Convex (production).** Create the project and its production deployment. Set the issuer:
`npx convex env set CLERK_JWT_ISSUER_DOMAIN <Clerk Frontend API URL> --prod`. Generate a Production
deploy key (with the `deployment:deploy` permission) and keep it for step 4.

**4. Vercel.** Import the repository, add the domain, and set the build command to
`npx convex deploy --cmd 'npm run build'`. Paste the variables listed under "Vercel" in the README's
environment table: Clerk's two keys and its Frontend API address, the Convex deploy key, `APP_URL`, the
Sentry values from step 5, and the three reviewer variables. Leave `CSP_REPORT_ONLY` unset (report-only).
Check that Deployment Protection leaves the production domain open. Add the DNS record Vercel shows
for the site (DNS only).

**5. Sentry.** Create the project and copy its DSN. Create an auth token yourself for source maps.

**6. Google sign-in (optional).** Create a Google Cloud OAuth client (web application, External consent
screen) with the redirect address exactly as Clerk shows it, publish it, and paste it into Clerk. A
published app needs a privacy policy address: use `/privacy` on the site once it is live. If this is not
done in time, leave Google sign-in off.

**7. Secrets and the stack.**

1. Generate the secrets and the settings and write them to Parameter Store, and the two signing secrets
   to the Convex production deployment:
   `node scripts/automation.mjs live-secrets --profile <p> --region us-east-1 --operator-email <address>
   --email-from <sender> --convex-site-url <the deployment's .convex.site address>`.
   It prints names only, refuses to overwrite a parameter that exists (the n8n encryption key must never
   change), and never handles the Resend key.
2. Deploy the stack in setup mode, with your public address as `SETUP_CIDR` (one address such as
   `203.0.113.7/32`, or a block of /24 to /32): from `infra/`, set `ALARM_EMAIL`, `BUDGET_EMAIL` and
   `SETUP_CIDR`, then `npx cdk deploy`. The app builds the server bundle first and refuses to continue
   if `deploy/` breaks a rule. `CDK_DEFAULT_ACCOUNT` comes from the profile.
3. Confirm the alarm email subscription (it needs a click) and, in Billing, that the budgets accept the
   `user:Project` tag filter.
4. In Cloudflare add the `n8n` A record, DNS only, pointing at the stack's `ElasticIp` output. Caddy
   fetches its certificate on the first request.

**8. n8n.** The first visit must be yours.

1. Open `https://n8n.shafigill.com` from the setup address, create the owner account, and turn on
   two-factor sign-in.
2. Open the credential called "Resend API" and paste the Resend key into it.
3. Redeploy the stack without `SETUP_CIDR`. Port 443 opens to the world, because Convex's calls come
   from changing addresses and the signature check is the gate.
4. Run the health check (below).
5. Last, set the two settings that switch the link on:
   `npx convex env set N8N_WEBHOOK_BASE_URL <the n8n host's /webhook address> --prod` and
   `npx convex env set APP_URL <the site's address> --prod`. The automation counts as configured only
   when all four settings exist, so nothing is sent before n8n answers. Rows queued earlier are sent
   by the sweep, which runs every 10 minutes and takes rows that have waited more than 15.

**9. Demo admin and demo data.** Sign in once as the demo admin through the normal sign-in page, so the
account is stored. Then:

```
npx convex run operator:grantAdmin '{"email":"<the demo admin address>"}' --prod
npx convex run seed:demo --prod
```

`seed:demo` is safe to run twice. The demo neighbours use example.com addresses and are never emailed.
`seed:clear` removes them (it also deletes a real member's loan on a demo listing). Then set the three
reviewer variables in Vercel (a new code, an end date at most 90 days ahead, and the demo account's
Clerk user id) and redeploy production. The demo account must be admin and have no second factor.

**10. Live pass.** In a real browser, with real email:

- Sign up with a real address. A request makes the owner's email arrive and shows on the loan's
  timeline. Approve, decline and call off each send the right email.
- Send a request to the n8n webhook with a bad signature: it gets 401.
- Stop n8n on the instance (Session Manager), make a request, start n8n again: the email goes out.
- The Automation tab shows the link healthy.
- The reviewer link signs in as the demo admin once; a second use of the same token fails; a wrong or
  expired code gets the 404; the audit log shows the use. Check the real redirect and the landing page
  with `curl -i` for `Referrer-Policy` and `Cache-Control`.
- A test error reaches Sentry with no address in it.
- Sign-in works under the report-only policy (watch the browser console for violations). Then set
  `CSP_REPORT_ONLY` to `false`, redeploy, and check sign-in again.
- Rehearse the teardown list on paper. Do not run it.

## Health check after every deploy

A failed attach of the data volume is invisible to CloudFormation, so a successful `cdk deploy` proves
nothing about the instance. After every deploy that replaces it (any change to `deploy/`, the workflows,
the boot script or the pinned image):

- `curl -i https://n8n.shafigill.com/healthz` answers 200. (In setup mode, run it from the setup
  address.)
- A POST to `/webhook/lendloop-loan-event` with no signature answers 401, a GET to it answers 405, and
  `/webhook-test/x` answers 404.
- The admin Automation tab shows the link configured and healthy.
- If n8n does not answer, open a Session Manager shell and read the boot output. The first start on a
  small instance runs all of n8n's database migrations and takes minutes.

## Changing what runs on the server

The instance is replaced, not patched, whenever the server bundle or the boot script changes. The data
is on a separate volume and carries over: the new instance attaches it at boot, retrying while the old
instance is terminated. Expect a few minutes in which notifications wait and are retried. After every
replacement, run the health check. A new machine image (`npm run pin-ami` in `infra/`, then a deploy)
replaces the instance the same way and keeps the data.

## Cost

About USD 18 to 20 a month for the instance, its address and its disks, plus a small amount for the
data volume and its snapshots. Everything else (Vercel, Convex, Clerk, Resend, Sentry, Cloudflare) runs
on free tiers. Budget alerts go to the budget address at USD 10 and USD 20, filtered by the tag
`Project=lendloop`; the second also warns on the forecast. A status-check alarm emails the alarm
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

**Others.** The n8n encryption key must not change: n8n could not read its credentials afterwards.
Replace the Resend key by pasting a new one into the credential. Clerk's and Convex's keys are replaced
on their own screens and then in Vercel, followed by a redeploy.

## Teardown

One command destroys the stack; the rest is leftovers it does not remove. Do them in this order.

1. From `infra/`, with the same environment variables as a deploy: `npx cdk destroy`. This removes the
   instance, its address, the data volume, the alarm and the budgets.
2. Delete the data volume's snapshots by hand. They survive a destroy and nothing expires them once the
   lifecycle policy is gone. They carry the tag `Project=lendloop`:
   `aws ec2 describe-snapshots --owner-ids self --filters Name=tag:Project,Values=lendloop`, then
   `aws ec2 delete-snapshot --snapshot-id <id>` for each.
3. Delete the parameters under `/lendloop/n8n/`: `POSTGRES_PASSWORD`, `N8N_ENCRYPTION_KEY`,
   `N8N_RUNNERS_AUTH_TOKEN`, `LENDLOOP_TO_N8N_SECRET`, `N8N_TO_LENDLOOP_SECRET`, `LENDLOOP_API_URL`,
   `EMAIL_FROM` and `OPERATOR_EMAIL` (`aws ssm delete-parameter --name /lendloop/n8n/<NAME>`).
4. Confirm no unattached volumes and no Elastic IPs remain in `us-east-1`.
5. Delete the CDK bootstrap stack (`CDKToolkit`) and empty its asset bucket first, including old
   versions; if the bucket or the image repository is kept when the stack goes, delete it by hand.
6. Delete the Cloudflare records: the `n8n` A record, the site's CNAME, Clerk's CNAMEs and Resend's
   records.
7. Delete the local `infra/cdk.out`.
8. Check next month's bill.

The Vercel project, the Convex project, the Clerk instance and the Sentry project are deleted in their
own dashboards.
