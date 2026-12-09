import { BadgeCheckIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";

// Shown beside a lender's first name once an admin has marked them a Trusted Lender.
export function TrustedLenderBadge() {
  return (
    <Badge variant="secondary">
      <BadgeCheckIcon data-icon="inline-start" aria-hidden="true" />
      Trusted Lender
    </Badge>
  );
}
