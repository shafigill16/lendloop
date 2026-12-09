import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

// An on/off switch. The project's shadcn set has no Switch, so this is a plain button with
// role="switch": a screen reader says its name and whether it is on, and Space and Enter flip it
// like any button. Give it a name with a <label htmlFor> or an aria-label.
export function SwitchButton({
  checked,
  onCheckedChange,
  className,
  ...props
}: Omit<
  ComponentProps<"button">,
  "type" | "role" | "onClick" | "aria-checked" | "children"
> & {
  checked: boolean;
  // Called with the state the person is asking for, which is the opposite of `checked`.
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "inline-flex h-6 w-11 shrink-0 items-center rounded-full border-2 border-transparent transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
        // Off is a darker grey than the usual pale track, so it still stands out from the page.
        checked ? "bg-primary" : "bg-muted-foreground/80",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none block size-5 rounded-full bg-background shadow-sm transition-transform",
          checked ? "translate-x-5" : "translate-x-0",
        )}
      />
    </button>
  );
}
