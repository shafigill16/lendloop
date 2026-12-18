# 8. n8n's data on a separate volume that survives instance replacement

Status: accepted. Date: 2026-12-18.

## Context

The instance is replaced, not patched, whenever its boot script or the server bundle changes. Left on
the root disk, the database, n8n's credentials and Caddy's certificates would go with it.

## Decision

Everything that must outlive the instance (Postgres, n8n's folder, Caddy's data) is on a separate
encrypted 10 GiB gp3 volume, mounted at `/var/lib/lendloop`. The new instance attaches the volume itself
at boot, retrying while the old instance is being terminated, and formats it only when it holds no
filesystem. Compose bind mounts refuse to start when the folder is missing, rather than starting on an
empty disk. Daily snapshots of that volume are kept for 7 days.

## Consequences

- A replacement keeps the data. It is also the reason a bundle change is cheap.
- A failed attach is invisible to CloudFormation, which reports success either way. After every
  replacement, run the health check: n8n answers on its health path and the Automation tab shows the
  link healthy.
- The volume goes with the stack, but its snapshots do not, and nothing expires them once the
  lifecycle policy is gone. The teardown list deletes them by hand.
- The root volume is disposable and not backed up.
