import type { ErrorEvent, NodeOptions } from "@sentry/nextjs";

// @sentry/nextjs does not re-export the transaction event type, so it is read off the option.
export type TransactionEvent = Parameters<NonNullable<NodeOptions["beforeSendTransaction"]>>[0];

// The last line of defence before an event leaves the app. The options in sentry-options.ts already
// switch off user information, cookies and bodies; this makes sure that no email address and no
// reviewer `code` or `token` query parameter is left in any text of the event (message, exception,
// breadcrumbs, URLs, tags, transaction names, extra data), and drops user, cookie and body fields
// if anything put them there anyway. It returns a copy and leaves the event it was given alone.

// Every part is bounded (local part 64, labels 63, at most 9 labels), so a very long run of letters
// and dots with no at sign cannot make the scan quadratic. The scrubber runs on every string of
// every event, so it must stay fast on a pasted blob or a minified line.
const EMAIL =
  /[A-Za-z0-9._%+-]{1,64}(?:@|%40)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/gi;
const SECRET_PARAMS = new Set(["code", "token"]);
// Keys whose string value is a bare query string ("a=1&b=2", no question mark).
const BARE_QUERY_KEYS = new Set(["query_string", "http.query", "url.query"]);

function isSecretParam(name: string): boolean {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // keep the raw name
  }
  return SECRET_PARAMS.has(decoded.trim().toLowerCase());
}

// "a=1&code=x&b=2" -> "a=1&b=2"
function filterQuery(query: string): string {
  return query
    .split("&")
    .filter((pair) => pair !== "" && !isSecretParam(pair.split("=")[0]))
    .join("&");
}

function scrubText(text: string): string {
  const noEmail = text.replace(EMAIL, "[email]");
  // Each "?query" inside the text (a full URL, a path, a sentence holding one).
  return noEmail.replace(/\?([^\s#"'<>]*)/g, (whole, query: string) => {
    const kept = filterQuery(query);
    return kept === query ? whole : kept === "" ? "" : `?${kept}`;
  });
}

function scrubValue(value: unknown, key: string | undefined, seen: WeakMap<object, unknown>): unknown {
  if (typeof value === "string") {
    if (key !== undefined && BARE_QUERY_KEYS.has(key) && !value.includes("?")) {
      return scrubText(filterQuery(value));
    }
    return scrubText(value);
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    // A list of [name, value] pairs under a query key: drop the secret pairs.
    const isPairs = key !== undefined && BARE_QUERY_KEYS.has(key);
    for (const item of value) {
      if (isPairs && Array.isArray(item) && typeof item[0] === "string" && isSecretParam(item[0])) continue;
      out.push(scrubValue(item, undefined, seen));
    }
    return out;
  }

  const out: Record<string, unknown> = {};
  seen.set(value, out);
  const isQueryObject = key !== undefined && BARE_QUERY_KEYS.has(key);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isQueryObject && isSecretParam(k)) continue;
    out[k] = scrubValue(v, k, seen);
  }
  return out;
}

export function scrubEvent<T extends ErrorEvent | TransactionEvent>(event: T): T {
  const out = scrubValue(event, undefined, new WeakMap()) as Record<string, unknown>;
  delete out.user;
  const request = out.request;
  if (request && typeof request === "object") {
    delete (request as Record<string, unknown>).cookies;
    delete (request as Record<string, unknown>).data;
  }
  return out as T;
}
