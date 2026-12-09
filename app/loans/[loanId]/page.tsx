"use client";

import { useMemo, type ReactNode } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useQueries } from "convex/react";
import { ArrowLeftIcon } from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type { LoanView } from "@/convex/loans";
import { LoanActions } from "@/components/loans/LoanActions";
import { LoanStatusBadge } from "@/components/loans/LoanStatusBadge";
import { MemberGate } from "@/components/MemberGate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { describeDays } from "@/lib/date-only";

function DetailSkeleton() {
  return (
    <div aria-busy="true">
      <p className="sr-only">Loading request</p>
      <div aria-hidden="true" className="flex max-w-2xl flex-col gap-4">
        <Skeleton className="h-9 w-2/3" />
        <Skeleton className="h-52 rounded-xl" />
      </div>
    </div>
  );
}

function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Button asChild variant="ghost" size="sm" className="-ml-2 self-start">
      <Link href={href}>
        <ArrowLeftIcon data-icon="inline-start" aria-hidden="true" />
        {label}
      </Link>
    </Button>
  );
}

// A request that is gone, was never there, or belongs to other people: the server answers all
// three the same way, so the page does too.
function Unavailable() {
  return (
    <>
      <BackLink href="/me/requests" label="My requests" />
      <div className="rounded-xl border border-dashed px-4 py-10">
        <h1 className="text-lg font-medium">This request isn&apos;t available.</h1>
      </div>
    </>
  );
}

// Back to the list this person works from. Someone who is neither the lender nor the borrower
// can only be an admin, since the server shows a loan to nobody else.
function backTo(loan: LoanView): { href: string; label: string } {
  if (loan.isOwner) return { href: "/me/incoming", label: "Incoming requests" };
  if (loan.isBorrower) return { href: "/me/requests", label: "My requests" };
  return { href: "/admin", label: "Admin" };
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-6">
      <dt className="text-sm text-muted-foreground sm:w-24 sm:shrink-0">
        {label}
      </dt>
      <dd className="min-w-0 text-sm font-medium wrap-anywhere">{children}</dd>
    </div>
  );
}

function LoanDetails({ loan }: { loan: LoanView }) {
  return (
    <>
      <BackLink {...backTo(loan)} />
      <div className="flex w-full max-w-2xl flex-col gap-8">
        <section aria-labelledby="loan-title" className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <h1
              id="loan-title"
              className="text-3xl font-semibold tracking-tight wrap-anywhere"
            >
              {loan.toolName}
            </h1>
            {loan.toolRemoved ? (
              <Badge variant="outline" className="self-start">
                Removed listing
              </Badge>
            ) : (
              <Link
                href={`/tools/${loan.toolId}`}
                className="self-start rounded-sm text-sm font-medium underline underline-offset-3 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                View listing
              </Link>
            )}
          </div>
          <Card>
            <CardContent className="flex flex-col gap-5">
              <dl className="flex flex-col gap-3">
                <Fact label="Status">
                  <LoanStatusBadge status={loan.status} overdue={loan.overdue} />
                </Fact>
                <Fact label="Dates">
                  {describeDays(loan.startDate, loan.endDate)}
                </Fact>
                <Fact label="Lender">
                  {loan.ownerFirstName}
                  {loan.isOwner && " (you)"}
                </Fact>
                <Fact label="Borrower">
                  {loan.borrowerFirstName}
                  {loan.isBorrower && " (you)"}
                </Fact>
              </dl>
              <LoanActions loan={loan} />
            </CardContent>
          </Card>
        </section>

        {/* Empty for now. The notification automation will list here what it sent for this loan,
            and when. */}
        <section
          aria-labelledby="automation-heading"
          className="flex flex-col gap-2"
        >
          <h2 id="automation-heading" className="text-lg font-medium">
            Automation activity
          </h2>
          <p className="text-sm text-muted-foreground">
            Notifications will appear here.
          </p>
        </section>
      </div>
    </>
  );
}

function LoanDetail() {
  const { loanId } = useParams<{ loanId: string }>();
  // The id comes from the address, so it can be anything. The server refuses one that is not a
  // loan id, and useQuery would throw that refusal into the page. useQueries hands it back as a
  // value, so a mangled link reads the same as a request that is not there. It must be given
  // the same object on every render, hence the memo.
  const queries = useMemo(
    () => ({
      loan: { query: api.loans.get, args: { loanId: loanId as Id<"loans"> } },
    }),
    [loanId],
  );
  const loan: LoanView | null | undefined | Error = useQueries(queries).loan;

  if (loan === undefined) return <DetailSkeleton />;
  if (loan === null || loan instanceof Error) return <Unavailable />;
  return <LoanDetails loan={loan} />;
}

export default function LoanPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <MemberGate
        fallback={<DetailSkeleton />}
        signedOut="Sign in to see this request."
      >
        <LoanDetail />
      </MemberGate>
    </main>
  );
}
