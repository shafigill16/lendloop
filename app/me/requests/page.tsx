"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { LoanList, LoansSkeleton } from "@/components/loans/LoanList";
import { MemberGate } from "@/components/MemberGate";
import { Button } from "@/components/ui/button";

const LOADING = "Loading your requests";

function Requests() {
  const loans = useQuery(api.loans.myRequests);
  return (
    <LoanList
      loans={loans}
      loadingLabel={LOADING}
      empty={
        <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed px-4 py-10">
          <p className="text-sm text-muted-foreground">
            You haven&apos;t asked to borrow anything yet.
          </p>
          <Button asChild>
            <Link href="/tools">Browse tools</Link>
          </Button>
        </div>
      }
    />
  );
}

export default function MyRequestsPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">My requests</h1>
        <p className="text-sm text-muted-foreground">
          The tools you have asked your neighbours to lend you.
        </p>
      </div>
      <MemberGate
        fallback={<LoansSkeleton label={LOADING} />}
        signedOut="Sign in to see the tools you have asked to borrow."
      >
        <Requests />
      </MemberGate>
    </main>
  );
}
