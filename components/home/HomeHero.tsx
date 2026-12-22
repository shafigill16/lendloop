"use client";

import Link from "next/link";
import { Authenticated, AuthLoading, Unauthenticated } from "convex/react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

// Signed-out visitors are sent to sign in, or down the page to how it is built. Someone who is
// already signed in goes straight to the tools.
function HeroActions() {
  return (
    <>
      <AuthLoading>
        <Skeleton aria-hidden="true" className="h-9 w-48" />
      </AuthLoading>
      <Unauthenticated>
        <div className="flex flex-wrap gap-3">
          <Button asChild size="lg">
            <Link href="/sign-in">Sign in to lend or borrow</Link>
          </Button>
          <Button asChild size="lg" variant="outline">
            <Link href="#how-its-built">See how it&apos;s built</Link>
          </Button>
        </div>
      </Unauthenticated>
      <Authenticated>
        <Button asChild size="lg">
          <Link href="/tools">Browse tools</Link>
        </Button>
      </Authenticated>
    </>
  );
}

export function HomeHero() {
  return (
    <section className="flex flex-col items-start gap-6">
      <h1 className="max-w-2xl text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
        Borrow what you need. Lend what you don&apos;t.
      </h1>
      <p className="max-w-2xl text-lg text-muted-foreground text-pretty">
        LendLoop is a neighbourhood board for lending and borrowing tools. List
        what you have, ask to borrow what you need, and get an email when
        someone answers.
      </p>
      <HeroActions />
      <p className="text-sm text-muted-foreground">
        A demonstration project. Demo data may be deleted at any time.
      </p>
    </section>
  );
}
