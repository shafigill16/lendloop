"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { CATEGORY_LABELS } from "@/convex/lib/constants";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

// All the public gets to see of the listings: the name and category of each tool that is not out
// on loan today, each one a link to its page. Nothing about who owns it: that stays behind sign-in.
export function PublicTools() {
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
      {tools.map((tool) => {
        const category = CATEGORY_LABELS[tool.category];
        return (
          <li key={tool._id}>
            <Link
              href={`/tools/${tool._id}`}
              aria-label={`${tool.name}, ${category}`}
              className="group/tool block rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <Card className="h-full transition-colors group-hover/tool:bg-muted/60 group-focus-visible/tool:bg-muted/60 motion-reduce:transition-none">
                <CardHeader>
                  {/* wrap-anywhere, not wrap-break-word: only it lets a long unbroken name shrink the card */}
                  <CardTitle className="wrap-anywhere">{tool.name}</CardTitle>
                  <Badge variant="secondary">{category}</Badge>
                </CardHeader>
              </Card>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
