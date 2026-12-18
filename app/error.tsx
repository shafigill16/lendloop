"use client";

import Link from "next/link";
import { ErrorReporter } from "@/components/ErrorReporter";
import { Button } from "@/components/ui/button";

// What the person sees when a page breaks while it is being drawn: a plain message and a way
// forward. The error itself is never shown. It can hold addresses or the person's own data, and
// the browser console still has it. It is reported to Sentry (when that is switched on), scrubbed.
export default function ErrorPage({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <ErrorReporter error={error} />
      <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed px-4 py-10">
        <h1 className="text-lg font-medium">Something went wrong.</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={retry}>Try again</Button>
          <Button asChild variant="outline">
            <Link href="/">Go to the home page</Link>
          </Button>
        </div>
      </div>
    </main>
  );
}
