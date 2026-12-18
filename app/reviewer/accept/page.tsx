"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth, useSignIn } from "@clerk/nextjs";
import { useConvexAuth, useMutation } from "convex/react";
import { TableSkeleton } from "@/components/admin/TableStates";
import { PageNotFound } from "@/components/PageNotFound";
import { api } from "@/convex/_generated/api";
import { createAuthGate, createReviewerAccept } from "@/lib/reviewer-accept";

// Where the private reviewer link ends up (app/api/reviewer sends the visitor here with a sign-in
// token from Clerk in the address). The page signs the visitor in with that ticket, once; tells the
// server the link was used, which writes the audit entry; and only then goes to the admin area.
// Every way it can fail ends the same way, on the app's not-found page. The steps themselves are in
// lib/reviewer-accept.ts, where they are tested; this page connects them to Clerk, Convex and the
// router.

function Accept() {
  const searchParams = useSearchParams();
  // Read once, then kept: the address is cleaned below, and nothing should read the token from it again.
  const [token] = useState(() => searchParams.get("token") || null);
  const [failed, setFailed] = useState(false);

  const { isLoaded, isSignedIn, signOut } = useAuth();
  const { signIn } = useSignIn();
  const { isAuthenticated } = useConvexAuth();
  const recordUse = useMutation(api.reviewer.recordUse);
  const router = useRouter();

  // The steps run across renders, and Clerk can replace its sign-in when a session ends, so they ask
  // for each of these at the moment they need it, not as it was when they began.
  const latest = useRef({ isSignedIn, signOut, signIn, recordUse, router });
  useEffect(() => {
    latest.current = { isSignedIn, signOut, signIn, recordUse, router };
  });

  // Convex's answer to "is the visitor signed in", as something the steps can wait for.
  const [gate] = useState(createAuthGate);
  useEffect(() => {
    gate.set(isAuthenticated);
  }, [gate, isAuthenticated]);

  // The steps, made once the first time they are wanted. They run at most once however often the
  // effect below does (React runs effects twice in development, and the ticket works once).
  const accept = useRef<ReturnType<typeof createReviewerAccept> | null>(null);

  // 0. Take the token out of the address as soon as the page has it. It is single-use and lasts a
  // minute, but there is no reason to leave it in the address bar, the history, or what an error
  // report says the address was while Clerk loads.
  useEffect(() => {
    if (token !== null) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [token]);

  // 1. Run the steps once Clerk has loaded.
  useEffect(() => {
    if (!isLoaded || token === null) return;
    accept.current ??= createReviewerAccept({
      hasSession: () => latest.current.isSignedIn === true,
      // The callback takes the place of Clerk's own redirect after sign-out, which would leave this page.
      signOut: () => latest.current.signOut(() => {}),
      signIn: () => latest.current.signIn,
      convex: gate,
      recordUse: () => latest.current.recordUse({}),
      router: { replace: (path) => latest.current.router.replace(path) },
      location: { replace: (url) => window.location.replace(url) },
      // One fixed stage name and, when there is one, a fixed word for why: never a message or the
      // token, so a failure on the live site can be told apart without leaking anything.
      log: (report) => console.warn("reviewer link: the sign-in did not complete", report),
    });
    void accept.current.run(token).then((result) => {
      if (result === "failed") setFailed(true);
    });
  }, [isLoaded, token, gate]);

  if (token === null || failed) return <PageNotFound />;
  return <TableSkeleton label="Signing you in" />;
}

export default function ReviewerAcceptPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      {/* useSearchParams needs a Suspense boundary above it in a page that is built ahead of time. */}
      <Suspense fallback={<TableSkeleton label="Signing you in" />}>
        <Accept />
      </Suspense>
    </main>
  );
}
