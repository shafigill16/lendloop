# LendLoop

Borrow what you need. Lend what you don't.

LendLoop is a neighbourhood tool-lending board. Neighbours list the tools they are happy to lend, and
others sign in to ask for them on the dates they need, for up to 30 days. The owner approves or
declines each request and marks the tool returned. Until the first day, either side can still call an
approved booking off. It is built with the Next.js App Router, Clerk for sign-in and Convex for the
backend and data. n8n automation is coming.

This is a short README. The full one comes later.

## Run it locally

You need Node.js 22 or newer.

1. Install the packages: `npm install`
2. Start Convex and leave it running: `npx convex dev`. The first run sets up a local deployment and
   writes `NEXT_PUBLIC_CONVEX_URL` and `CONVEX_DEPLOYMENT` to `.env.local`.
3. Add the Clerk variables listed in `.env.example` to `.env.local`. That file says where each value
   comes from. `.env.local` is never committed.
4. Tell the Convex deployment which Clerk instance to trust:
   `npx convex env set CLERK_JWT_ISSUER_DOMAIN <the Clerk Frontend API URL>`
5. In a second terminal, start the app: `npm run dev`, then open http://localhost:3000.

## Tests

`npm test` runs the whole suite with Vitest. The backend tests use convex-test, so they need no Convex
deployment and no Clerk keys.

GitHub Actions runs `npm run typecheck`, `npm run lint`, `npm test` and a secret scan on every push and
pull request.
