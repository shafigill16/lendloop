"use client";

import { useParams } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { CATEGORY_LABELS } from "@/convex/lib/constants";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";

export const SIGNED_OUT_PLAIN = "Sign in to see this tool and ask to borrow it.";
export const SIGNED_OUT_NAMED = "Sign in to see who lends it and ask to borrow it.";

// What a visitor who is signed out sees of a tool page. The public list already shows every tool
// that is free to borrow today, by name and category, so if this tool is in it that much is shown
// here too: nothing about who owns it. A tool that is not in the list (out on loan, taken down, or
// not a tool at all) gets the plain prompt, which says nothing about whether it exists.
export function SignedOutTool() {
  const { toolId } = useParams<{ toolId: string }>();
  const tools = useQuery(api.tools.listPublic);

  if (tools === undefined) {
    return (
      <div aria-busy="true" className="flex flex-col gap-3">
        <p className="sr-only">Loading tool</p>
        <Skeleton aria-hidden="true" className="h-9 w-64 max-w-full" />
        <Skeleton aria-hidden="true" className="h-5 w-24" />
      </div>
    );
  }

  const tool = tools.find((entry) => entry._id === toolId);
  if (!tool) {
    return <p className="text-sm text-muted-foreground">{SIGNED_OUT_PLAIN}</p>;
  }

  return (
    <div className="flex flex-col items-start gap-3">
      {/* wrap-anywhere so a long unbroken name cannot push the page wider than the screen */}
      <h1 className="text-2xl font-semibold tracking-tight wrap-anywhere">
        {tool.name}
      </h1>
      <Badge variant="secondary">{CATEGORY_LABELS[tool.category]}</Badge>
      <p className="text-sm text-muted-foreground">{SIGNED_OUT_NAMED}</p>
    </div>
  );
}
