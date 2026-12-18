import { clerkClient } from "@clerk/nextjs/server";
import type { NextRequest } from "next/server";
import { clientAddress, createRateLimiter } from "@/lib/rate-limit";
import { checkReviewerRequest, readReviewerEnv } from "@/lib/reviewer-link";

// The private link for reviewers: GET /api/reviewer?code=<the code>. With the right code, while the
// link is on and has not ended, it asks Clerk for a sign-in token for the demo account and sends
// the visitor on to /reviewer/accept, which signs them in. Anything else is one plain 404.
// How the link is switched on and off, and what the code must be, is in lib/reviewer-link.ts.
//
// Nothing here may be written to a log, an error or a redirect except as said below: not the code,
// not the token, and not the address that was asked for (it holds the code).

// A sign-in token lasts 30 days unless it is told otherwise, and works once. It is only ever
// needed for the one hop to the accept page, so it lasts a minute.
const TOKEN_SECONDS = 60;

// Best effort, and kept in this copy of the route's memory (see lib/rate-limit.ts). Wrong codes
// count as much as right ones.
const limiter = createRateLimiter({
  limit: 10,
  windowMs: 60_000,
  maxKeys: 1_000,
});

// The one answer to every request that is not let through: a wrong code, a link that is switched
// off or has ended, a visitor over the limit, a failure on the way. It has no body, and says
// nothing that tells one of those from another. The headers on it are the same every time too.
function refuse(): Response {
  return new Response(null, {
    status: 404,
    headers: { "Cache-Control": "no-store" },
  });
}

// The HTTP status of a failed call to Clerk, when it has one: the one thing about the failure that
// is safe to log. The message of an error from an API client can quote what it was sent.
function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const now = Date.now();
    if (!limiter.allow(clientAddress(request.headers), now)) return refuse();

    // Read now, not when the server started. That only matters within one deployment: on Vercel a
    // changed variable reaches a new deployment only (see lib/reviewer-link.ts).
    const env = readReviewerEnv();
    const result = checkReviewerRequest({
      code: request.nextUrl.searchParams.get("code"),
      env,
      now: new Date(now),
    });
    // env is already trimmed (readReviewerEnv), and an ok result means the user id is there.
    if (result !== "ok" || !env.userId) return refuse();

    const client = await clerkClient();
    const { token } = await client.signInTokens.createSignInToken({
      userId: env.userId,
      expiresInSeconds: TOKEN_SECONDS,
    });
    if (!token) throw new Error("no token");

    // The server's own trace of a use of the link: one fixed line for each token issued. The audit
    // row is written from the browser, after sign-in, so a token redeemed without the accept page
    // would leave no row; this line is what such a use leaves. It says nothing about the request: no
    // code, no token, no address and no user id.
    console.info("reviewer link: a sign-in token was issued");

    // A relative address, so where it leads does not depend on what host the server believes it
    // has. The token is the only thing in it. The Referrer-Policy is also set for this path in
    // next.config.ts: Next keeps the config's global one over a header on a route's own Response.
    return new Response(null, {
      status: 307,
      headers: {
        Location: `/reviewer/accept?token=${encodeURIComponent(token)}`,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch (error) {
    console.error("reviewer link: the visitor could not be signed in", {
      status: statusOf(error),
    });
    return refuse();
  }
}
