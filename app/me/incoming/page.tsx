"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { LoanList, LoansSkeleton } from "@/components/loans/LoanList";
import { MemberGate } from "@/components/MemberGate";
import { Button } from "@/components/ui/button";

const LOADING = "Loading incoming requests";

function Incoming() {
  const loans = useQuery(api.loans.incoming);
  return (
    <LoanList
      loans={loans}
      loadingLabel={LOADING}
      empty={
        <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed px-4 py-10">
          <p className="text-sm text-muted-foreground">
            Nobody has asked to borrow your tools yet.
          </p>
          <Button asChild variant="outline">
            <Link href="/me/listings">My listings</Link>
          </Button>
        </div>
      }
    />
  );
}

export default function IncomingPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">
          Incoming requests
        </h1>
        <p className="text-sm text-muted-foreground">
          What your neighbours have asked to borrow from you.
        </p>
      </div>
      <MemberGate
        fallback={<LoansSkeleton label={LOADING} />}
        signedOut="Sign in to answer the requests to borrow your tools."
      >
        <Incoming />
      </MemberGate>
    </main>
  );
}
