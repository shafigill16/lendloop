"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { Authenticated, AuthLoading, Unauthenticated } from "convex/react";
import { useMe } from "@/components/StoreUser";
import { Button } from "@/components/ui/button";

// Right after sign-up someone is signed in but users.store has not written their row yet, and
// every member query would be refused with USER_NOT_STORED. So the page waits here, showing its
// loading state, and only mounts what asks the server for data once the row is there.
function WhenStored({
  fallback,
  children,
}: {
  fallback: ReactNode;
  children: ReactNode;
}) {
  const { isLoading } = useMe();
  return isLoading ? fallback : children;
}

// What a page for signed-in members shows in each state: `fallback` while sign-in or the
// person's account is still being sorted out, a way in for a visitor who is signed out, and
// `children` once the server will answer. Gated on Convex's view of sign-in, so it agrees with
// what the server will accept.
export function MemberGate({
  fallback,
  signedOut,
  children,
}: {
  fallback: ReactNode;
  // Why a visitor who is signed out would want to sign in, on this page.
  signedOut: string;
  children: ReactNode;
}) {
  return (
    <>
      <AuthLoading>{fallback}</AuthLoading>
      <Unauthenticated>
        <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed px-4 py-10">
          <p className="text-sm text-muted-foreground">{signedOut}</p>
          <Button asChild>
            <Link href="/sign-in">Sign in to lend or borrow</Link>
          </Button>
        </div>
      </Unauthenticated>
      <Authenticated>
        <WhenStored fallback={fallback}>{children}</WhenStored>
      </Authenticated>
    </>
  );
}
