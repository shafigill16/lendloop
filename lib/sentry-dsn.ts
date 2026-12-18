// The address events are posted to, taken from the DSN ("https://<key>@o123.ingest.sentry.io/456"
// gives "https://o123.ingest.sentry.io"). The content security policy's connect-src uses it.
// Undefined for an unset or malformed DSN, so no host is added. Kept in a module of its own so the
// policy (and the proxy that imports it) carry none of the Sentry options or scrubbing code.
export function sentryIngestOrigin(dsn: string | undefined): string | undefined {
  const trimmed = dsn?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.host ? url.origin : undefined;
  } catch {
    return undefined;
  }
}
