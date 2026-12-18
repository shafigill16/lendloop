# 7. DNS only, and Caddy rather than a proxy in front

Status: accepted. Date: 2026-12-18.

## Context

Cloudflare holds the domain. It can also proxy traffic (hide the server's address, cache, filter) or
act as an access gateway for the n8n editor. The callers of the webhooks (Convex) have no fixed
addresses, and Clerk's and Resend's records must not be proxied.

## Decision

Every record is DNS only. The `n8n` name points straight at the instance's Elastic IP, and Caddy on the
instance gets and renews its own certificate and is the only thing in front of n8n. Caddy answers 404
for `/webhook-test`, allows only POST on `/webhook`, and passes the rest to n8n. The editor is protected
by n8n's own login with two-factor sign-in, and there is no access gateway.

## Consequences

- One layer to understand and one certificate to manage. Port 80 must reach Caddy for the certificate
  checks.
- The server's address is public, and nothing filters traffic before it. The signature check is the
  gate on the webhook paths, and the security group limits the rest.
- No shield against a flood of requests. A proxy would add one, at the price of a second place where TLS
  and rules have to be right.
