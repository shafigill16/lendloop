"use client";

import { useEffect, useRef } from "react";
import {
  Authenticated,
  useConvexAuth,
  useMutation,
  useQuery,
} from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";

// The one message for a users.store that failed, kept under a fixed id so a second failure takes
// its place instead of stacking another.
export const STORE_FAILED_TOAST_ID = "store-user-failed";

// Runs users.store and says so if it did not work. Until the person's row exists every page stays
// on its loading state, so the message does not time out: a message that faded away would leave
// them looking at grey bars with no word about why. What went wrong goes to the console, not to
// the person. A later success takes the message down.
export async function storeAccount(
  store: () => Promise<unknown>,
): Promise<void> {
  try {
    await store();
    toast.dismiss(STORE_FAILED_TOAST_ID);
  } catch (error) {
    console.error("users.store failed", error);
    toast.error(
      "We couldn't finish setting up your account. Please refresh the page.",
      { id: STORE_FAILED_TOAST_ID, duration: Infinity },
    );
  }
}

// Runs once each time someone signs in: creates their row the first time, and keeps their
// name and email in step with their sign-in token after that.
function StoreOnSignIn() {
  const store = useMutation(api.users.store);
  // React Strict Mode runs effects twice in development; this keeps it to one call.
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void storeAccount(store);
  }, [store]);

  return null;
}

// Mounted once in the root layout. Renders nothing; it only waits for sign-in.
export function StoreUser() {
  return (
    <Authenticated>
      <StoreOnSignIn />
    </Authenticated>
  );
}

// True while we cannot yet say who this person is. Right after sign-up they are signed in but
// users.store has not run, so users.me is still null: that is "loading", not "no such user".
// For someone signed out, null is the final answer.
export function isMeLoading(
  auth: { isLoading: boolean; isAuthenticated: boolean },
  me: unknown,
): boolean {
  if (auth.isLoading || me === undefined) return true;
  return auth.isAuthenticated && me === null;
}

// The signed-in person's record: first name, role, Trusted Lender badge, and whether an
// email is on file (never the email itself). Pages show a loading state while isLoading.
export function useMe() {
  const auth = useConvexAuth();
  const me = useQuery(api.users.me);
  return { me, isLoading: isMeLoading(auth, me) };
}
