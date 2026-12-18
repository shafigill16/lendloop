import type { ErrorEvent } from "@sentry/nextjs";
import { scrubEvent, type TransactionEvent } from "./sentry-scrub";

// The one options object every Sentry.init receives (browser, server and edge), so the personal
// data rules live in a single place.
//
// In @sentry/nextjs 11 an unset `dataCollection` collects everything, user identity and request
// bodies included, so every category is set here. Nothing is sent at all while NEXT_PUBLIC_SENTRY_DSN
// is unset (local runs and CI): the three config files skip Sentry.init when `dsn` is undefined.

// Headers and parameters that point at a person: forwarded addresses, remote addresses, proxies,
// user ids (Sentry's own suggested list). Sentry's built-in list already covers auth, token,
// cookie and session names; this adds the ones that identify without being a credential.
const PERSON_TERMS: string[] = ["forwarded", "-ip", "remote-", "via", "-user"];

export const sentryOptions = {
  // An empty value counts as unset.
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN || undefined,
  // About one request in twenty is traced. Well inside the free plan.
  tracesSampleRate: 0.05,
  // No session replay: replay records what people see. No `integrations` entry adds it, and
  // the two replay sample rates are left unset.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: {
      request: { deny: [...PERSON_TERMS] },
      response: { deny: [...PERSON_TERMS] },
    },
    httpBodies: [] as Array<"incomingRequest" | "outgoingRequest" | "incomingResponse" | "outgoingResponse">,
    // The reviewer link carries `code` and `token`; they never leave the browser or server.
    urlQueryParams: { deny: [...PERSON_TERMS, "code", "token"] },
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    // Local variable values in stack frames could hold a reviewer code, a token or an address.
    stackFrameVariables: false,
    // Queue task arguments (a Kafka message key) and MCP request and response content.
    queues: false,
    mcp: { inputs: false, outputs: false },
    graphQL: { document: false, variables: false },
  },
  beforeSend: (event: ErrorEvent): ErrorEvent => scrubEvent(event),
  beforeSendTransaction: (event: TransactionEvent): TransactionEvent => scrubEvent(event),
};

// The host events are posted to, taken from the DSN ("https://<key>@o123.ingest.sentry.io/456" gives
// "o123.ingest.sentry.io"), for the content security policy's connect-src. Undefined for an unset
// or malformed DSN, so no host is added.
export function sentryIngestHost(dsn: string | undefined): string | undefined {
  const trimmed = dsn?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.host || undefined;
  } catch {
    return undefined;
  }
}
