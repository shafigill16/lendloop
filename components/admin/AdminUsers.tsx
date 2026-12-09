"use client";

import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type { AdminUser } from "@/convex/admin";
import { SwitchButton } from "@/components/admin/SwitchButton";
import { EmptyState, TableSkeleton } from "@/components/admin/TableStates";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { messageFrom } from "@/lib/error-message";

const ROLE_LABELS: Record<AdminUser["role"], string> = {
  admin: "Admin",
  user: "User",
};

// The server call behind the switch, as useMutation hands it out.
type SetTrusted = (args: {
  userId: Id<"users">;
  trusted: boolean;
}) => Promise<unknown>;

// Marks the member a Trusted Lender, or takes the badge away, then says how it went in a toast:
// who it was done for when it worked, and the server's own words when it refused. It always
// finishes, so the row can always put its switch back.
export async function runTrustedChange(
  member: Pick<AdminUser, "_id" | "name">,
  trusted: boolean,
  setTrusted: SetTrusted,
): Promise<void> {
  try {
    await setTrusted({ userId: member._id, trusted });
    toast.success(
      trusted
        ? `${member.name} is now a Trusted Lender.`
        : `${member.name} is no longer a Trusted Lender.`,
    );
  } catch (err) {
    toast.error(messageFrom(err));
  }
}

function UserRow({ member }: { member: AdminUser }) {
  const setTrusted = useMutation(api.admin.setTrusted);
  // While the server is answering the switch waits. It shows what the server holds, so it turns
  // when the change has gone through, and stays where it was when the change was refused.
  const [busy, setBusy] = useState(false);

  async function change(trusted: boolean) {
    if (busy) return;
    setBusy(true);
    await runTrustedChange(member, trusted, setTrusted);
    setBusy(false);
  }

  return (
    <TableRow>
      <TableCell className="font-medium whitespace-normal wrap-anywhere">
        {member.name}
      </TableCell>
      <TableCell>
        <Badge variant={member.role === "admin" ? "default" : "outline"}>
          {ROLE_LABELS[member.role]}
        </Badge>
      </TableCell>
      <TableCell className="tabular-nums">{member.listingCount}</TableCell>
      <TableCell>
        <SwitchButton
          checked={member.trustedLender}
          onCheckedChange={(trusted) => void change(trusted)}
          disabled={busy}
          aria-label={`Trusted Lender: ${member.name}`}
        />
      </TableCell>
    </TableRow>
  );
}

// Every member by whole name, with their role, how many listings they have up, and the switch
// for the Trusted Lender badge. The role is only shown: an admin is made with the operator
// command. The query carries no email, so there is none to show.
export function AdminUsers() {
  const users = useQuery(api.admin.users);

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        Everyone who has signed in, newest first. A Trusted Lender gets a badge
        beside their first name on their listings.
      </p>

      {users === undefined ? (
        <TableSkeleton label="Loading users" />
      ) : users.length === 0 ? (
        <EmptyState>Nobody has signed in yet.</EmptyState>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Listings</TableHead>
              <TableHead>Trusted Lender</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map((member) => (
              <UserRow key={member._id} member={member} />
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
