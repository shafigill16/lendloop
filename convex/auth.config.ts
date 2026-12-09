import type { AuthConfig } from "convex/server";

// Convex trusts sign-in tokens issued by this Clerk instance for the "convex" audience.
// CLERK_JWT_ISSUER_DOMAIN is the Clerk Frontend API URL, set with `npx convex env set`.
export default {
  providers: [
    {
      domain: process.env.CLERK_JWT_ISSUER_DOMAIN!,
      applicationID: "convex",
    },
  ],
} satisfies AuthConfig;
