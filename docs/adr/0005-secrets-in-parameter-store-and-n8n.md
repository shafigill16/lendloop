# 5. Secrets only in Parameter Store and n8n credentials

Status: accepted. Date: 2026-12-18.

## Context

The server needs a database password, an encryption key, two signing secrets and a Resend key. The
repository will be public, and the stack's template and the instance's boot script are plain text.

## Decision

- The server's secrets are SecureString parameters under `/lendloop/n8n/` in Parameter Store. The
  instance role can read that path and nothing else: an explicit deny on reading any other parameter
  wins over the managed Session Manager policy, which allows reading all of them. The containers cannot
  reach the role, because the instance's metadata hop limit is 1. `scripts/automation.mjs live-secrets` generates
  them, writes them, and prints names only. It refuses to overwrite an existing parameter, because the
  n8n encryption key must never change.
- The boot script reads the parameters, writes a private `.env` for Compose, and puts the signing
  secrets into n8n as encrypted credentials. The signing secrets are never in a container's environment.
- The Resend key is pasted by the operator into n8n's credential. No script handles it.
- The site's secrets live only on the variable screens of Vercel and Convex.
- No secret is in the repository, a commit, a command line or a log. CI scans for them, and
  `scripts/check-docs.mjs` rejects secret shapes in the documents.

## Consequences

- A leaked repository or template reveals no secret, and the AWS account id is not in the template.
- Rotating a signing secret is one command plus a re-run of the boot script on the instance
  (see the deploy guide).
- Parameter Store's standard tier has no per-secret charge. A secrets manager would add one and
  rotation features this project does not use.
- Anyone with access to the AWS account or to Session Manager on the instance can read them. The
  SecureStrings use the account's default key (`aws/ssm`), which any principal of the account that can
  call `ssm:GetParameter` can decrypt through, so the role's deny does not stop other principals. A
  customer-managed key is the later hardening.
