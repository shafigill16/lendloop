import * as Sentry from "@sentry/nextjs";
import { sentryOptions } from "./lib/sentry-options";

// Browser side. Nothing is initialised, so nothing is sent, while NEXT_PUBLIC_SENTRY_DSN is unset.
if (sentryOptions.dsn) {
  Sentry.init(sentryOptions);
}

// Lets Sentry follow page-to-page navigations.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
