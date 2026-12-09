"use client";

import Link from "next/link";
import {
  Authenticated,
  AuthLoading,
  Unauthenticated,
  useQuery,
} from "convex/react";
import { api } from "@/convex/_generated/api";
import { CATEGORY_LABELS } from "@/convex/lib/constants";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

// Signed-out visitors are sent to sign in. Someone who already has goes straight to the tools.
function HomeCta() {
  return (
    <>
      <AuthLoading>
        <Skeleton aria-hidden="true" className="h-9 w-48" />
      </AuthLoading>
      <Unauthenticated>
        <Button asChild size="lg">
          <Link href="/sign-in">Sign in to lend or borrow</Link>
        </Button>
      </Unauthenticated>
      <Authenticated>
        <Button asChild size="lg">
          <Link href="/tools">Browse tools</Link>
        </Button>
      </Authenticated>
    </>
  );
}

// All the public gets to see of the listings: the name and category of each tool that is not
// out on loan today. Nothing about who owns it, so there is nothing to link to.
function PublicTools() {
  const tools = useQuery(api.tools.listPublic);

  if (tools === undefined) {
    return (
      <div aria-busy="true">
        <p className="sr-only">Loading tools</p>
        <div
          aria-hidden="true"
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
        >
          <Skeleton className="h-20 rounded-xl" />
          <Skeleton className="h-20 rounded-xl" />
          <Skeleton className="h-20 rounded-xl" />
        </div>
      </div>
    );
  }

  if (tools.length === 0) {
    return (
      <p className="rounded-xl border border-dashed px-4 py-10 text-center text-sm text-muted-foreground">
        No tools available to borrow right now.
      </p>
    );
  }

  return (
    <ul role="list" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {tools.map((tool) => (
        <li key={tool._id}>
          <Card>
            <CardHeader>
              {/* wrap-anywhere, not wrap-break-word: only it lets a long unbroken name shrink the card */}
              <CardTitle className="wrap-anywhere">{tool.name}</CardTitle>
              <Badge variant="secondary">{CATEGORY_LABELS[tool.category]}</Badge>
            </CardHeader>
          </Card>
        </li>
      ))}
    </ul>
  );
}

export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-12 px-4 py-12 sm:py-16">
      <section className="flex flex-col items-start gap-6">
        <h1 className="max-w-2xl text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
          Borrow what you need. Lend what you don&apos;t.
        </h1>
        <HomeCta />
      </section>
      <section
        aria-labelledby="available-tools"
        className="flex flex-col gap-4"
      >
        <h2 id="available-tools" className="text-lg font-medium">
          Available tools
        </h2>
        <PublicTools />
      </section>
    </main>
  );
}
