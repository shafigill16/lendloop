"use client";

import { AdminListings } from "@/components/admin/AdminListings";
import { AdminLoans } from "@/components/admin/AdminLoans";
import { AdminUsers } from "@/components/admin/AdminUsers";
import { AuditLogTable } from "@/components/admin/AuditLogTable";
import { AutomationHealth } from "@/components/admin/AutomationHealth";
import { TableSkeleton } from "@/components/admin/TableStates";
import { MemberGate } from "@/components/MemberGate";
import { PageNotFound } from "@/components/PageNotFound";
import { useMe } from "@/components/StoreUser";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

// The five tabs. Only the open tab is mounted, so only its query is running.
function AdminTabs() {
  return (
    <>
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Admin</h1>
        <p className="text-sm text-muted-foreground">
          Take listings down, look over every loan, mark Trusted Lenders, read
          the audit log and keep an eye on the email automation.
        </p>
      </div>
      <Tabs defaultValue="listings" className="gap-4">
        {/* The five tabs need about 340 px, and a phone gives them about 328. In a strip of their
            own they scroll sideways when there is not room, and do not run off the page.
            Overflow in one direction makes the other one scroll too, so a tab's 1-2 px underline
            would show a tiny vertical scrollbar: it is switched off. */}
        <div className="max-w-full overflow-x-auto overflow-y-hidden">
          <TabsList>
            <TabsTrigger value="listings">Listings</TabsTrigger>
            <TabsTrigger value="loans">Loans</TabsTrigger>
            <TabsTrigger value="users">Users</TabsTrigger>
            <TabsTrigger value="audit">Audit log</TabsTrigger>
            <TabsTrigger value="automation">Automation</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="listings">
          <AdminListings />
        </TabsContent>
        <TabsContent value="loans">
          <AdminLoans />
        </TabsContent>
        <TabsContent value="users">
          <AdminUsers />
        </TabsContent>
        <TabsContent value="audit">
          <AuditLogTable />
        </TabsContent>
        <TabsContent value="automation">
          <AutomationHealth />
        </TabsContent>
      </Tabs>
    </>
  );
}

// Reached once the person's own record is there (MemberGate waits for it). The server refuses
// every admin query from anyone else; this keeps those queries from being asked at all, and
// keeps the tabs off the screen.
function AdminArea() {
  const { me } = useMe();
  // Anyone who is not an admin gets the page-not-found page: it says nothing about why, or that
  // there is an admin area at all.
  return me?.role === "admin" ? <AdminTabs /> : <PageNotFound />;
}

export default function AdminPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <MemberGate
        fallback={<TableSkeleton label="Loading page" />}
        signedOut="Sign in to continue."
      >
        <AdminArea />
      </MemberGate>
    </main>
  );
}
