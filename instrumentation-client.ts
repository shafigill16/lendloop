import * as Sentry from "@sentry/nextjs";
import { initSentry } from "./lib/sentry-init";

// Browser side. Nothing is initialised, so nothing is sent, while NEXT_PUBLIC_SENTRY_DSN is unset.
initSentry(Sentry.init);

// Lets Sentry follow page-to-page navigations.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
