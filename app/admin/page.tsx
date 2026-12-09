"use client";

import Link from "next/link";
import { AdminListings } from "@/components/admin/AdminListings";
import { AdminLoans } from "@/components/admin/AdminLoans";
import { AdminUsers } from "@/components/admin/AdminUsers";
import { AuditLogTable } from "@/components/admin/AuditLogTable";
import { TableSkeleton } from "@/components/admin/TableStates";
import { MemberGate } from "@/components/MemberGate";
import { useMe } from "@/components/StoreUser";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

// What anyone who is not an admin sees. It says nothing about why, or that there is an admin
// area at all.
function NotFound() {
  return (
    <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed px-4 py-10">
      <h1 className="text-lg font-medium">Page not found</h1>
      <Button asChild variant="outline">
        <Link href="/">Go to the home page</Link>
      </Button>
    </div>
  );
}

// The four tabs. Only the open tab is mounted, so only its query is running.
function AdminTabs() {
  return (
    <>
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Admin</h1>
        <p className="text-sm text-muted-foreground">
          Take listings down, look over every loan, mark Trusted Lenders and read
          the audit log.
        </p>
      </div>
      <Tabs defaultValue="listings" className="gap-4">
        <TabsList>
          <TabsTrigger value="listings">Listings</TabsTrigger>
          <TabsTrigger value="loans">Loans</TabsTrigger>
          <TabsTrigger value="users">Users</TabsTrigger>
          <TabsTrigger value="audit">Audit log</TabsTrigger>
        </TabsList>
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
      </Tabs>
    </>
  );
}

// Reached once the person's own record is there (MemberGate waits for it). The server refuses
// every admin query from anyone else; this keeps those queries from being asked at all, and
// keeps the tabs off the screen.
function AdminArea() {
  const { me } = useMe();
  return me?.role === "admin" ? <AdminTabs /> : <NotFound />;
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
