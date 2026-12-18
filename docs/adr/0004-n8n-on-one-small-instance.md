# 4. n8n on one small instance, not on managed services

Status: accepted. Date: 2026-12-18.

## Context

n8n needs a long-running process and a database, and must be reachable at a stable address that email
and webhook callers can use. The budget is about USD 18 to 20 a month in total.

## Decision

One EC2 t4g.small in us-east-1 runs Caddy, n8n (3.5.5), its task runner and Postgres with Docker Compose.
It sits in a new VPC with one public subnet, no NAT gateway, no load balancer and no managed database,
and has one Elastic IP. The whole stack is defined with the AWS CDK in `infra/`, and the instance has no
SSH: shell access is through Session Manager.

## Consequences

- The fixed cost is the instance, its address and its disks. A load balancer or a NAT gateway alone
  would cost about as much as the instance.
- It is a single point of failure. While the instance is replaced, notifications wait and are retried
  (decision 2), and a long outage ends rows as failed after about two and a half hours.
- Postgres and n8n share a small machine, so memory limits and a swap file keep it steady, and the first
  start takes minutes.
- A status-check alarm and two budget alerts (USD 10 and USD 20, filtered by the cost allocation tag
  `Project=lendloop`) watch the instance.
- Nothing here would survive real load or an availability target. The README says what would change.
