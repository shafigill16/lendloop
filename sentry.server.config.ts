import * as Sentry from "@sentry/nextjs";
import { sentryOptions } from "./lib/sentry-options";

// Node.js server side. Nothing is sent while NEXT_PUBLIC_SENTRY_DSN is unset.
if (sentryOptions.dsn) {
  Sentry.init(sentryOptions);
}
