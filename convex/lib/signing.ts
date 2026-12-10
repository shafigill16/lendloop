// Signing for the requests that go between Convex and n8n, in both directions. The sender puts two
// headers on a request. The receiver rebuilds the signed text from the request it got and checks
// the signature against it. Web Crypto only, with no Node modules, so it runs in Convex's own
// runtime.

export const TIMESTAMP_HEADER = "x-lendloop-timestamp";
export const SIGNATURE_HEADER = "x-lendloop-signature";

// How far the timestamp on a request may be from the receiver's clock, either way. A recorded
// request stops working again once it is older than this.
export const MAX_SKEW_SECONDS = 300;

// The four things a signature covers.
export type SignedParts = {
  method: string;
  // The path with its query string, exactly as sent: "/automation/overdue" or "/a?x=1".
  path: string;
  // The raw body text, "" when there is none.
  body: string;
  // Unix time in whole seconds.
  timestamp: number;
};

// The text that is signed: timestamp, method in capitals, path and body, one to a line. Change
// any of the four and the signature no longer fits.
export function canonicalString(p: SignedParts): string {
  return `${p.timestamp}\n${p.method.toUpperCase()}\n${p.path}\n${p.body}`;
}

// A secret is set only when it is exactly 64 lowercase hex digits (32 random bytes written out).
// Callers check this before signing or verifying, so a missing, empty or half-pasted secret
// switches the link off instead of being used as a weak key.
export function isSecretConfigured(secret: string | undefined): secret is string {
  return typeof secret === "string" && /^[0-9a-f]{64}$/.test(secret);
}

function utf8(text: string) {
  return new TextEncoder().encode(text);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Only called on text that is already known to be an even number of hex digits.
function fromHex(hex: string) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

// The key is the secret's own 64 characters as UTF-8 text, not the 32 bytes they spell in hex.
function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

// "v1=" and then the HMAC-SHA256 of the canonical text, as 64 lowercase hex digits.
export async function sign(secret: string, p: SignedParts): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret), utf8(canonicalString(p)));
  return `v1=${toHex(new Uint8Array(mac))}`;
}

// The two headers to send with a request, stamped with the time given in milliseconds. The
// timestamp is that time in whole seconds.
export async function signedHeaders(
  secret: string,
  p: Omit<SignedParts, "timestamp">,
  nowMs: number,
): Promise<Record<string, string>> {
  const timestamp = Math.floor(nowMs / 1000);
  return {
    [TIMESTAMP_HEADER]: String(timestamp),
    [SIGNATURE_HEADER]: await sign(secret, { ...p, timestamp }),
  };
}

export type VerifyResult =
  | { ok: true }
  | {
      ok: false;
      reason: "not_configured" | "missing" | "malformed" | "stale" | "mismatch";
    };

const TIMESTAMP_SHAPE = /^\d+$/;
const SIGNATURE_SHAPE = /^v1=[0-9a-f]{64}$/;

// Checks a request that came in. `timestamp` and `signature` are the two header values, null when
// the header was not sent. The first check that fails is the reason given, in this order: the
// secret is not set, a header is missing, a header is the wrong shape, the timestamp is outside
// the window, the signature does not fit. Only the last one needs the secret's key, and
// crypto.subtle.verify does that comparison in constant time, so no signature is ever compared
// as a string.
export async function verify(
  secret: string | undefined,
  r: {
    method: string;
    path: string;
    body: string;
    timestamp: string | null;
    signature: string | null;
  },
  nowMs: number,
): Promise<VerifyResult> {
  if (!isSecretConfigured(secret)) return { ok: false, reason: "not_configured" };
  if (r.timestamp === null || r.signature === null) return { ok: false, reason: "missing" };

  // The signed text is built from the number, so the header has to be written the way sign writes
  // it: digits only and no leading zeros. Then the text checked is exactly the text received.
  const timestamp = Number(r.timestamp);
  if (
    !TIMESTAMP_SHAPE.test(r.timestamp) ||
    String(timestamp) !== r.timestamp ||
    !SIGNATURE_SHAPE.test(r.signature)
  ) {
    return { ok: false, reason: "malformed" };
  }

  // Written as "not inside the window", not "outside it": with a clock reading that is not a number
  // the gap is NaN, and NaN is neither bigger nor smaller than anything. The other way round it
  // would count as fresh and turn the window off.
  if (!(Math.abs(nowMs - timestamp * 1000) <= MAX_SKEW_SECONDS * 1000)) {
    return { ok: false, reason: "stale" };
  }

  const matches = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    fromHex(r.signature.slice("v1=".length)),
    utf8(canonicalString({ method: r.method, path: r.path, body: r.body, timestamp })),
  );
  return matches ? { ok: true } : { ok: false, reason: "mismatch" };
}
