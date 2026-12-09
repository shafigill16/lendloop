"use client";

import { useState, type ReactNode } from "react";
import { useMutation } from "convex/react";
import {
  CalendarXIcon,
  CheckIcon,
  PackageCheckIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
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

// Cancelling a booking is the same server call as cancelling a request, but the two are told
// apart here so each has its own button, its own question and its own toast.
export type LoanAction =
  | "approve"
  | "decline"
  | "cancel"
  | "cancelBooking"
  | "callOff"
  | "markReturned";

// What this person may do with the loan as it stands now. The server is the authority: it
// refuses anyone else, any other status, and a booking that is acted on at the wrong moment. This
// only keeps buttons that would be refused off the screen. `started` comes from the server, so
// the screen and the server agree on which side of the first day a loan is.
function actionsFor(
  loan: Pick<LoanView, "status" | "isOwner" | "isBorrower" | "started">,
): LoanAction[] {
  if (loan.status === "requested") {
    if (loan.isOwner) return ["approve", "decline"];
    if (loan.isBorrower) return ["cancel"];
  }
  if (loan.status === "approved") {
    // Until its first day an approved loan is a booking, and either side can end it. From then on
    // the tool is out, and only the owner closes the loan, by marking it returned.
    if (loan.isOwner) return [loan.started ? "markReturned" : "callOff"];
    if (loan.isBorrower && !loan.started) return ["cancelBooking"];
  }
  return [];
}

// The server call behind each action, as useMutation hands it out.
type Mutations = Record<
  LoanAction,
  (args: { loanId: Id<"loans"> }) => Promise<unknown>
>;

// Where each action is wired to the server.
export function useLoanMutations(): Mutations {
  return {
    approve: useMutation(api.loans.approve),
    decline: useMutation(api.loans.decline),
    cancel: useMutation(api.loans.cancel),
    cancelBooking: useMutation(api.loans.cancel),
    callOff: useMutation(api.loans.callOff),
    markReturned: useMutation(api.loans.markReturned),
  };
}

// What the toast says when each action worked.
const DONE: Record<LoanAction, string> = {
  approve: "Request approved.",
  decline: "Request declined.",
  cancel: "Request cancelled.",
  cancelBooking: "Booking cancelled.",
  callOff: "Booking called off.",
  markReturned: "Marked as returned.",
};

// Does one action on a loan: calls its own server function, then says how it went in a toast.
// That is `DONE` when it worked, and the server's own words when it refused (a request that has
// moved on, dates that now clash, a booking that has started since the page was drawn). It always
// finishes, so the caller can always put its buttons back.
export async function runLoanAction(
  action: LoanAction,
  loanId: Id<"loans">,
  mutations: Mutations,
): Promise<void> {
  try {
    await mutations[action]({ loanId });
    toast.success(DONE[action]);
  } catch (err) {
    toast.error(messageFrom(err));
  }
}

const ICONS: Record<LoanAction, LucideIcon> = {
  approve: CheckIcon,
  decline: XIcon,
  cancel: XIcon,
  cancelBooking: XIcon,
  callOff: CalendarXIcon,
  markReturned: PackageCheckIcon,
};

// Everything but approving asks first: each of these ends the loan or answers it for good.
type ConfirmedAction = Exclude<LoanAction, "approve">;

type ConfirmCopy = {
  // The words printed on the button that opens the question.
  label: string;
  // Several rows on one page have the same buttons, so a screen reader is told which one this is.
  // It starts with the words printed on the button.
  accessibleName: string;
  title: string;
  description: string;
  keepLabel: string;
  confirmLabel: string;
};

// The question each of those puts to the person, and what will follow from the answer.
export function confirmCopy(
  action: ConfirmedAction,
  loan: LoanView,
): ConfirmCopy {
  const { toolName, ownerFirstName: owner, borrowerFirstName: borrower } = loan;
  const when = formatDateRange(loan.startDate, loan.endDate);
  switch (action) {
    case "decline":
      return {
        label: "Decline",
        accessibleName: `Decline ${borrower}'s request for ${toolName}`,
        title: "Decline this request?",
        description: `${borrower} asked to borrow ${toolName} for ${when}. This can't be undone.`,
        keepLabel: "Go back",
        confirmLabel: "Decline request",
      };
    case "cancel":
      return {
        label: "Cancel request",
        accessibleName: `Cancel request for ${toolName}`,
        title: "Cancel this request?",
        description: `Your request to borrow ${toolName} from ${owner} for ${when} will be called off. This can't be undone.`,
        keepLabel: "Keep request",
        confirmLabel: "Cancel request",
      };
    case "cancelBooking":
      return {
        label: "Cancel booking",
        accessibleName: `Cancel booking for ${toolName}`,
        title: "Cancel this booking?",
        description: `${owner} approved your request to borrow ${toolName} for ${when}. If you cancel, ${owner} will be told and the days will be free for others. This can't be undone.`,
        keepLabel: "Keep booking",
        confirmLabel: "Cancel booking",
      };
    case "callOff":
      return {
        label: "Call off",
        accessibleName: `Call off ${borrower}'s booking for ${toolName}`,
        title: "Call off this booking?",
        description: `You approved ${borrower}'s request to borrow ${toolName} for ${when}. If you call it off, ${borrower} will be told and the days will be free again. This can't be undone.`,
        keepLabel: "Keep booking",
        confirmLabel: "Call off booking",
      };
    case "markReturned":
      return {
        label: "Mark returned",
        accessibleName: `Mark returned: ${toolName}`,
        title: "Mark this tool as returned?",
        description: `This confirms ${toolName} is back with you. ${borrower} will be sent a receipt, and this can't be undone.`,
        keepLabel: "Not yet",
        confirmLabel: "Mark returned",
      };
  }
}

// A button that asks first, for what cannot be taken back. Declining and cancelling are shown as
// the serious steps they are; marking a tool returned is good news, only final.
function ConfirmButton({
  copy,
  icon,
  destructive,
  disabled,
  onConfirm,
}: {
  copy: ConfirmCopy;
  icon: ReactNode;
  destructive: boolean;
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
          aria-label={copy.accessibleName}
        >
          {icon}
          {copy.label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            {copy.description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{copy.keepLabel}</AlertDialogCancel>
          <AlertDialogAction
            variant={destructive ? "destructive" : "default"}
            onClick={onConfirm}
          >
            {copy.confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// The buttons for what the person looking at this loan may do with it. The borrower can cancel a
// request that is still waiting, and a booking that has not started. The owner can approve or
// decline a request, call a booking off before its first day, and once the tool is out, mark it
// returned. Draws nothing when there is nothing to do. Approving is the only one that does not
// ask first.
export function LoanActions({ loan }: { loan: LoanView }) {
  const mutations = useLoanMutations();
  // One action at a time: while the server is answering, the buttons wait.
  const [busy, setBusy] = useState(false);

  async function perform(action: LoanAction) {
    if (busy) return;
    setBusy(true);
    await runLoanAction(action, loan._id, mutations);
    setBusy(false);
  }

  const actions = actionsFor(loan);
  if (actions.length === 0) return null;

  return (
    // Above the stretched link of a row, so the buttons can be pressed.
    <div className="relative z-10 flex shrink-0 flex-wrap items-center gap-2">
      {actions.map((action) => {
        const Icon = ICONS[action];
        const icon = <Icon data-icon="inline-start" aria-hidden="true" />;
        if (action === "approve") {
          return (
            <Button
              key={action}
              type="button"
              size="sm"
              disabled={busy}
              aria-label={`Approve ${loan.borrowerFirstName}'s request for ${loan.toolName}`}
              onClick={() => void perform(action)}
            >
              {icon}
              Approve
            </Button>
          );
        }
        return (
          <ConfirmButton
            key={action}
            copy={confirmCopy(action, loan)}
            icon={icon}
            destructive={action !== "markReturned"}
            disabled={busy}
            onConfirm={() => void perform(action)}
          />
        );
      })}
    </div>
  );
}
