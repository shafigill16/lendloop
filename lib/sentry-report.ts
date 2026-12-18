import * as Sentry from "@sentry/nextjs";
import { sentryOptions } from "./sentry-options";

// Reports an error caught by a page's error boundary. Skipped when no DSN is set, like every other
// place Sentry starts, so local runs and CI send nothing. The event is scrubbed on its way out
// (sentry-options.ts), and the error is never shown to the person.
export function reportError(error: unknown, dsn: string | undefined = sentryOptions.dsn): void {
  if (!dsn) return;
  Sentry.captureException(error);
}
