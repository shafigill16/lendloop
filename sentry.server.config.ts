import * as Sentry from "@sentry/nextjs";
import { initSentry } from "./lib/sentry-init";

// Node.js server side. Nothing is sent while NEXT_PUBLIC_SENTRY_DSN is unset.
initSentry(Sentry.init);
