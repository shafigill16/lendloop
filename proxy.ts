import { clerkMiddleware } from "@clerk/nextjs/server";
import { authorizedPartiesFor } from "./lib/csp";

// Runs Clerk on every page and API request so the sign-in session reaches the app. It blocks
// nothing: pages decide what to show, and every permission check lives in the Convex functions.
//
// authorizedParties limits which origins a session token may come from to the app's own address
// (APP_URL), which protects against a cookie leaking from a sibling subdomain. Without APP_URL
// Clerk's default check applies.
const authorizedParties = authorizedPartiesFor(process.env.APP_URL);

export default clerkMiddleware(authorizedParties ? { authorizedParties } : {});

export const config = {
  matcher: [
    // Everything except Next.js internals and static files (unless a static name is in the query).
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes.
    "/(api|trpc)(.*)",
    // Clerk's Frontend API proxy path.
    "/__clerk/(.*)",
  ],
};
