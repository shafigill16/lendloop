"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth, useSignIn } from "@clerk/nextjs";
import { useConvexAuth, useMutation } from "convex/react";
import { TableSkeleton } from "@/components/admin/TableStates";
import { PageNotFound } from "@/components/PageNotFound";
import { api } from "@/convex/_generated/api";

// Where the private reviewer link ends up (app/api/reviewer sends the visitor here with a sign-in
// token from Clerk in the address). The page signs the visitor in with that ticket, once; tells the
// server the link was used, which writes the audit entry; and only then goes to the admin area.
// Every way it can fail ends the same way, on the app's not-found page.

const ADMIN_PATH = "/admin";

// signing-in: the ticket is being used. signed-in: there is a session, and the use is still to be
// recorded. failed: it did not work, whatever the reason.
type Step = "signing-in" | "signed-in" | "failed";

function Accept() {
  const searchParams = useSearchParams();
  // Read once, then kept: the address is cleaned below, and nothing should read the token from it again.
  const [token] = useState(() => searchParams.get("token") || null);
  const [step, setStep] = useState<Step>("signing-in");

  const { isLoaded, isSignedIn, signOut } = useAuth();
  const { signIn } = useSignIn();
  const { isAuthenticated } = useConvexAuth();
  const recordUse = useMutation(api.reviewer.recordUse);
  const router = useRouter();

  // Each of the two steps runs once. React runs effects twice in development, and the second run
  // would use a ticket that works only once.
  const started = useRef(false);
  const recorded = useRef(false);
  // Clerk's way of writing an address so a session survives Safari's cookie limits. It is given to
  // the callback that finalize() runs, and used when the visitor is sent on.
  const decorate = useRef<((url: string) => string) | null>(null);

  // 0. Take the token out of the address as soon as the page has it. It is single-use and lasts a
  // minute, but there is no reason to leave it in the address bar, the history, or what an error
  // report says the address was while Clerk loads.
  useEffect(() => {
    if (token !== null) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [token]);

  // 1. Sign in with the ticket.
  useEffect(() => {
    if (!isLoaded || token === null || started.current) return;
    started.current = true;

    void (async () => {
      try {
        // Clerk refuses a sign-in while this browser has a session ("You're already signed in", in
        // single-session mode), so whoever is signed in is signed out first. The callback takes the
        // place of Clerk's own redirect after sign-out, which would leave this page.
        if (isSignedIn) await signOut(() => {});
        const { error } = await signIn.ticket({ ticket: token });
        // A bad, used or timed-out token is an error; so is a user who needs more than a ticket
        // (a second factor), which the demo account should not.
        if (error || signIn.status !== "complete") {
          setStep("failed");
          return;
        }
        const { error: finalizeError } = await signIn.finalize({
          navigate: ({ decorateUrl }) => {
            decorate.current = decorateUrl;
          },
        });
        setStep(finalizeError ? "failed" : "signed-in");
      } catch {
        // What went wrong is not shown or logged: the errors of a sign-in can hold what was sent.
        setStep("failed");
      }
    })();
  }, [isLoaded, isSignedIn, signIn, signOut, token]);

  // 2. Record the use, once Convex knows who the visitor is, then go to the admin area. Going comes
  // last on purpose: a visit that is not in the audit log does not go on.
  useEffect(() => {
    if (step !== "signed-in" || !isAuthenticated || recorded.current) return;
    recorded.current = true;

    void (async () => {
      try {
        await recordUse({});
      } catch {
        // No entry in the log, no session: sign the visitor out again and show the not-found page.
        setStep("failed");
        await signOut(() => {}).catch(() => {});
        return;
      }
      const to = decorate.current?.(ADMIN_PATH) ?? ADMIN_PATH;
      // Clerk may give back a whole address (https://...), which needs a full page load.
      if (to.startsWith("http")) window.location.href = to;
      else router.replace(to);
    })();
  }, [step, isAuthenticated, recordUse, router, signOut]);

  if (token === null || step === "failed") return <PageNotFound />;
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
