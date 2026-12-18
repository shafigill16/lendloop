"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";

// The last resort when the root layout itself breaks. It replaces the whole page, so it brings its
// own html and body. The error is reported (the event is scrubbed first) but never shown.
export default function GlobalError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        <main style={{ margin: "4rem auto", maxWidth: "32rem", padding: "0 1rem", fontFamily: "system-ui, sans-serif" }}>
          <h1 style={{ fontSize: "1.125rem", fontWeight: 500 }}>Something went wrong.</h1>
          <button type="button" onClick={() => retry()}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
