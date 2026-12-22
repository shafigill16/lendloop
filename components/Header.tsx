"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { UserButton } from "@clerk/nextjs";
import { Authenticated, AuthLoading, Unauthenticated } from "convex/react";
import { Logo } from "@/components/Logo";
import { useMe } from "@/components/StoreUser";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

const MEMBER_LINKS = [
  { href: "/tools", label: "Tools" },
  { href: "/me/listings", label: "My listings" },
  { href: "/me/requests", label: "My requests" },
  { href: "/me/incoming", label: "Incoming" },
];
const ADMIN_LINK = { href: "/admin", label: "Admin" };

// The page links and the account menu for someone who is signed in.
function SignedInNav() {
  const { me } = useMe();
  const pathname = usePathname();
  // The Admin link is a convenience only: the admin page and the server check the role themselves.
  const links =
    me?.role === "admin" ? [...MEMBER_LINKS, ADMIN_LINK] : MEMBER_LINKS;

  return (
    <>
      {/* On a phone the links drop to their own row under the wordmark and the account menu. */}
      <nav
        aria-label="Main"
        className="order-last flex w-full flex-wrap gap-1 sm:order-none sm:w-auto sm:flex-1"
      >
        {links.map(({ href, label }) => {
          const current = pathname === href || pathname.startsWith(`${href}/`);
          return (
            <Button
              key={href}
              asChild
              variant="ghost"
              size="sm"
              className="text-muted-foreground aria-[current=page]:bg-muted aria-[current=page]:text-foreground"
            >
              <Link href={href} aria-current={current ? "page" : undefined}>
                {label}
              </Link>
            </Button>
          );
        })}
      </nav>
      <div className="ml-auto flex items-center">
        <UserButton />
      </div>
    </>
  );
}

// On every page, from the root layout. Which half shows follows Convex's view of sign-in, so it
// agrees with what the server will accept.
export function Header() {
  return (
    <header className="border-b">
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 sm:py-3">
        <Link
          href="/"
          aria-label="LendLoop home"
          className="rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <Logo />
        </Link>
        <AuthLoading>
          <Skeleton aria-hidden="true" className="ml-auto h-7 w-28" />
        </AuthLoading>
        <Unauthenticated>
          <Button asChild size="sm" className="ml-auto">
            <Link href="/sign-in">Sign in to lend or borrow</Link>
          </Button>
        </Unauthenticated>
        <Authenticated>
          <SignedInNav />
        </Authenticated>
      </div>
    </header>
  );
}
