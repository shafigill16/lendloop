import type { ReactNode } from "react";
import type { LoanStatus } from "@/convex/lib/constants";
import type { LoanView } from "@/convex/loans";
import { LoanRow } from "@/components/loans/LoanRow";
import { Skeleton } from "@/components/ui/skeleton";

// A request is Waiting for the owner's answer, Active from the day it is approved until the tool
// is back, and Past once it has ended, however it ended.
export type LoanGroupKey = "waiting" | "active" | "past";

export const LOAN_GROUPS: ReadonlyArray<{ key: LoanGroupKey; title: string }> = [
  { key: "waiting", title: "Waiting" },
  { key: "active", title: "Active" },
  { key: "past", title: "Past" },
];

// Written for every status, so a new one cannot be added without saying where it goes.
const GROUP_OF: Record<LoanStatus, LoanGroupKey> = {
  requested: "waiting",
  approved: "active",
  declined: "past",
  cancelled: "past",
  returned: "past",
};

// Splits loans into the three groups. Within a group they keep the order they came in, which is
// newest first from the server. An overdue loan is still an approved one, so it stays Active.
export function groupLoans(
  loans: readonly LoanView[],
): Record<LoanGroupKey, LoanView[]> {
  const groups: Record<LoanGroupKey, LoanView[]> = {
    waiting: [],
    active: [],
    past: [],
  };
  for (const loan of loans) groups[GROUP_OF[loan.status]].push(loan);
  return groups;
}

export function LoansSkeleton({ label }: { label: string }) {
  return (
    <div aria-busy="true">
      <p className="sr-only">{label}</p>
      <div aria-hidden="true" className="flex flex-col gap-3">
        <Skeleton className="h-24 rounded-xl" />
        <Skeleton className="h-24 rounded-xl" />
        <Skeleton className="h-24 rounded-xl" />
      </div>
    </div>
  );
}

// What a page of requests shows, given the answer from the server: a skeleton while it has not
// come, `empty` when there are no loans at all, and otherwise the loans under their headings.
// A heading with nothing under it is left out.
export function LoanList({
  loans,
  loadingLabel,
  empty,
}: {
  loans: readonly LoanView[] | undefined;
  loadingLabel: string;
  empty: ReactNode;
}) {
  if (loans === undefined) return <LoansSkeleton label={loadingLabel} />;
  if (loans.length === 0) return empty;

  const groups = groupLoans(loans);
  return (
    <div className="flex flex-col gap-8">
      {LOAN_GROUPS.map(({ key, title }) =>
        groups[key].length === 0 ? null : (
          <section
            key={key}
            aria-labelledby={`loans-${key}`}
            className="flex flex-col gap-3"
          >
            <h2 id={`loans-${key}`} className="text-lg font-medium">
              {title}
            </h2>
            <ul role="list" className="flex flex-col gap-3">
              {groups[key].map((loan) => (
                <li key={loan._id}>
                  <LoanRow loan={loan} />
                </li>
              ))}
            </ul>
          </section>
        ),
      )}
    </div>
  );
}
