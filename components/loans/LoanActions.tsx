"use client";

import { useState, type ReactNode } from "react";
import { useMutation } from "convex/react";
import { CheckIcon, PackageCheckIcon, XIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { LoanView } from "@/convex/loans";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { formatDateRange } from "@/lib/date-only";
import { messageFrom } from "@/lib/error-message";

type LoanAction = "approve" | "decline" | "cancel" | "markReturned";

// What this person may do with the loan as it stands now. The server is the authority: it
// refuses anyone else and any other status. This only keeps buttons that would be refused off
// the screen.
function actionsFor(
  loan: Pick<LoanView, "status" | "isOwner" | "isBorrower">,
): LoanAction[] {
  if (loan.status === "requested") {
    if (loan.isOwner) return ["approve", "decline"];
    if (loan.isBorrower) return ["cancel"];
  }
  if (loan.status === "approved" && loan.isOwner) return ["markReturned"];
  return [];
}

// Calls the server for one action and says how it went in a toast: `done` when it worked, the
// server's own words when it refused (a request that has moved on, dates that now clash). It
// always finishes, so the caller can always put its buttons back.
export async function runLoanAction(
  call: () => Promise<unknown>,
  done: string,
): Promise<void> {
  try {
    await call();
    toast.success(done);
  } catch (err) {
    toast.error(messageFrom(err));
  }
}

// A button that asks first, for what cannot be taken back.
function ConfirmButton({
  label,
  accessibleName,
  icon,
  title,
  description,
  keepLabel,
  confirmLabel,
  disabled,
  onConfirm,
}: {
  label: string;
  accessibleName: string;
  icon: ReactNode;
  title: string;
  description: string;
  keepLabel: string;
  confirmLabel: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled}
          aria-label={accessibleName}
        >
          {icon}
          {label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            {description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{keepLabel}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// The buttons for what the person looking at this loan may do with it: the borrower can cancel
// a request that is still waiting; the owner can approve or decline it, and once it is approved,
// mark the tool returned. Draws nothing when there is nothing to do. Declining and cancelling
// ask first; approving and marking returned do not.
export function LoanActions({ loan }: { loan: LoanView }) {
  const approve = useMutation(api.loans.approve);
  const decline = useMutation(api.loans.decline);
  const cancel = useMutation(api.loans.cancel);
  const markReturned = useMutation(api.loans.markReturned);
  // One action at a time: while the server is answering, the buttons wait.
  const [busy, setBusy] = useState(false);

  async function perform(call: () => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    await runLoanAction(call, done);
    setBusy(false);
  }

  const actions = actionsFor(loan);
  if (actions.length === 0) return null;

  const { _id: loanId, toolName } = loan;
  const when = formatDateRange(loan.startDate, loan.endDate);

  return (
    // Above the stretched link of a row, so the buttons can be pressed.
    <div className="relative z-10 flex shrink-0 flex-wrap items-center gap-2">
      {actions.includes("approve") && (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          aria-label={`Approve ${loan.borrowerFirstName}'s request for ${toolName}`}
          onClick={() =>
            void perform(() => approve({ loanId }), "Request approved.")
          }
        >
          <CheckIcon data-icon="inline-start" aria-hidden="true" />
          Approve
        </Button>
      )}
      {actions.includes("decline") && (
        <ConfirmButton
          label="Decline"
          accessibleName={`Decline ${loan.borrowerFirstName}'s request for ${toolName}`}
          icon={<XIcon data-icon="inline-start" aria-hidden="true" />}
          title="Decline this request?"
          description={`${loan.borrowerFirstName} asked to borrow ${toolName} for ${when}. This can't be undone.`}
          keepLabel="Go back"
          confirmLabel="Decline request"
          disabled={busy}
          onConfirm={() =>
            void perform(() => decline({ loanId }), "Request declined.")
          }
        />
      )}
      {actions.includes("cancel") && (
        <ConfirmButton
          label="Cancel request"
          accessibleName={`Cancel request for ${toolName}`}
          icon={<XIcon data-icon="inline-start" aria-hidden="true" />}
          title="Cancel this request?"
          description={`Your request to borrow ${toolName} from ${loan.ownerFirstName} for ${when} will be called off. This can't be undone.`}
          keepLabel="Keep request"
          confirmLabel="Cancel request"
          disabled={busy}
          onConfirm={() =>
            void perform(() => cancel({ loanId }), "Request cancelled.")
          }
        />
      )}
      {actions.includes("markReturned") && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          aria-label={`Mark returned: ${toolName}`}
          onClick={() =>
            void perform(() => markReturned({ loanId }), "Marked as returned.")
          }
        >
          <PackageCheckIcon data-icon="inline-start" aria-hidden="true" />
          Mark returned
        </Button>
      )}
    </div>
  );
}
