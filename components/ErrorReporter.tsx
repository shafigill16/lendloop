"use client";

import { useEffect } from "react";
import { reportError } from "@/lib/sentry-report";

// Sits inside an error page and reports what broke, once per error. Draws nothing.
export function ErrorReporter({ error }: { error: unknown }) {
  useEffect(() => {
    reportError(error);
  }, [error]);
  return null;
}
