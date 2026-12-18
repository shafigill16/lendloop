import { sentryOptions } from "./sentry-options";

// The gate the three config files (browser, server, edge) go through: Sentry is started only when a
// DSN is set, so local runs and CI send nothing. `init` is Sentry.init, passed in by each file so
// each runtime loads its own build of the SDK. Returns whether it started.
export function initSentry(
  init: (options: typeof sentryOptions) => unknown,
  options: typeof sentryOptions = sentryOptions,
): boolean {
  if (!options.dsn) return false;
  init(options);
  return true;
}
