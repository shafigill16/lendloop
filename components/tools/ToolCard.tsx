import Link from "next/link";
import { CATEGORY_LABELS, CONDITION_LABELS } from "@/convex/lib/constants";
import type { ToolSummary } from "@/convex/tools";
import { AvailabilityBadge } from "@/components/tools/AvailabilityBadge";
import { TrustedLenderBadge } from "@/components/tools/TrustedLenderBadge";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

// One listing on the board. The whole card is the link to the tool's page: the name is the link,
// and its ::after stretches over the card. Other members appear by first name and the Trusted
// Lender badge only.
export function ToolCard({ tool }: { tool: ToolSummary }) {
  return (
    <Card className="relative h-full has-[a:focus-visible]:ring-3 has-[a:focus-visible]:ring-ring/50">
      <CardHeader>
        {/* wrap-anywhere, not wrap-break-word: only it lets a long unbroken name shrink the card */}
        <CardTitle className="wrap-anywhere">
          <Link
            href={`/tools/${tool._id}`}
            className="outline-none after:absolute after:inset-0"
          >
            {tool.name}
          </Link>
        </CardTitle>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{CATEGORY_LABELS[tool.category]}</Badge>
          <Badge variant="outline">{CONDITION_LABELS[tool.condition]}</Badge>
          {tool.isMine && <Badge>Yours</Badge>}
        </div>
      </CardHeader>
      {tool.description !== "" && (
        <CardContent>
          <p className="line-clamp-3 text-sm wrap-anywhere whitespace-pre-line text-muted-foreground">
            {tool.description}
          </p>
        </CardContent>
      )}
      <CardFooter className="mt-auto flex-wrap justify-between gap-x-3 gap-y-2">
        <p className="flex flex-wrap items-center gap-1.5 text-sm">
          <span className="text-muted-foreground">Lent by</span>
          <span className="font-medium wrap-anywhere">
            {tool.ownerFirstName}
          </span>
          {tool.ownerTrusted && <TrustedLenderBadge />}
        </p>
        <AvailabilityBadge availability={tool.availability} />
      </CardFooter>
    </Card>
  );
}
