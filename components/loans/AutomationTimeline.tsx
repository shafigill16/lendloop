"use client";

import { useMemo } from "react";
import { useQueries } from "convex/react";
import {
  CheckIcon,
  ClockIcon,
  MinusIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type { TimelineEntry } from "@/convex/lib/timeline";
import { TimeAgo } from "@/components/TimeAgo";
import { Skeleton } from "@/components/ui/skeleton";
import { AGO_REFRESH_MS } from "@/lib/time-ago";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";

// What each kind of entry looks like. The icon is for the eyes. The word is for everyone else: a
// screen reader hears it in front of the entry, so no icon is left without a name.
const TONES: Record<
  TimelineEntry["tone"],
  { Icon: LucideIcon; word: string; className: string }
> = {
  done: { Icon: CheckIcon, word: "Done", className: "text-foreground" },
  waiting: {
    Icon: ClockIcon,
    word: "Waiting",
    className: "text-muted-foreground",
  },
  problem: {
    Icon: TriangleAlertIcon,
    word: "Problem",
    className: "text-destructive",
  },
  // Left unsent on purpose: held while notifications are paused, or not emailed at all.
  muted: {
    Icon: MinusIcon,
    word: "Not sent",
    className: "text-muted-foreground",
  },
};

function TimelineSkeleton() {
  return (
    <div aria-busy="true">
      <p className="sr-only">Loading automation activity</p>
      <div aria-hidden="true" className="flex flex-col gap-3">
        <Skeleton className="h-5 w-3/4" />
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-5 w-1/2" />
      </div>
    </div>
  );
}

function Entry({ entry, now }: { entry: TimelineEntry; now: number }) {
  const { Icon, word, className } = TONES[entry.tone];
  return (
    <li className="flex items-start gap-2.5 text-sm">
      <Icon
        aria-hidden="true"
        className={cn("mt-0.5 size-4 shrink-0", className)}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
        <p
          className={cn(
            "wrap-anywhere",
            entry.tone === "muted" && "text-muted-foreground",
          )}
        >
          <span className="sr-only">{`${word}: `}</span>
          {entry.text}
        </p>
        <TimeAgo
          at={entry.at}
          now={now}
          className="shrink-0 text-xs text-muted-foreground"
        />
      </div>
    </li>
  );
}

// What the section says for each answer from the server: a skeleton until it comes, the words
// below when it could not be had or when there is nothing yet, and otherwise the entries.
function Entries({
  entries,
  now,
}: {
  entries: TimelineEntry[] | undefined | Error;
  now: number;
}) {
  if (entries === undefined) return <TimelineSkeleton />;
  if (entries instanceof Error) {
    return (
      <p className="text-sm text-muted-foreground">
        Couldn&apos;t load this right now. Try reloading the page.
      </p>
    );
  }
  if (entries.length === 0) {
    return <p className="text-sm text-muted-foreground">Nothing sent yet.</p>;
  }
  return (
    <ul role="list" className="flex flex-col gap-3">
      {entries.map((entry) => (
        <Entry key={entry.key} entry={entry} now={now} />
      ))}
    </ul>
  );
}

// What the automation has done for a loan: each email it was asked to send, and each overdue
// reminder, newest first, with how long ago. The two people on the loan see it, and admins.
export function AutomationTimeline({ loanId }: { loanId: Id<"loans"> }) {
  // useQueries and not useQuery, so that a failure comes back as a value to show here. Thrown, it
  // would take the whole page down, and with it the buttons that answer the request. It must be
  // given the same object on every render, hence the memo.
  const queries = useMemo(
    () => ({
      timeline: { query: api.automationAdmin.timeline, args: { loanId } },
    }),
    [loanId],
  );
  const entries: TimelineEntry[] | null | undefined | Error =
    useQueries(queries).timeline;
  const now = useNow(AGO_REFRESH_MS);

  // null is for someone who may not see the loan at all. The page says so for the loan itself, and
  // there is nothing to add to that.
  if (entries === null) return null;

  return (
    <section
      aria-labelledby="automation-heading"
      className="flex flex-col gap-2"
    >
      <h2 id="automation-heading" className="text-lg font-medium">
        Automation activity
      </h2>
      <Entries entries={entries} now={now} />
    </section>
  );
}
