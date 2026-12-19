import type { Metadata } from "next";

export const metadata: Metadata = { title: "Privacy" };

const ISSUES_URL = "https://github.com/shafigill16/lendloop/issues";

// What the site does with personal data, in plain words. A public page, no sign-in and nothing
// fetched, so it is static. Each statement is true of the code: change the code, change this page.
export default function PrivacyPage() {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">Privacy</h1>
        <p className="text-sm text-muted-foreground">
          Last updated: 2026-12-19
        </p>
      </div>

      <p>
        LendLoop is a demonstration project run by one person. It is not a
        business. This page says plainly what it does with your data.
      </p>

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-medium">What is collected</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Your sign-in identity from Clerk: your name and email address and,
            if you sign in with Google, your basic Google profile.
          </li>
          <li>
            What you create: tool listings, loan requests and loan decisions.
          </li>
          <li>
            The notification and reminder emails sent about your loans, and
            whether each was delivered.
          </li>
        </ul>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-medium">Who handles it</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>Clerk handles sign-in.</li>
          <li>Convex holds the database.</li>
          <li>Vercel hosts the website.</li>
          <li>Resend delivers the emails.</li>
          <li>n8n, running on AWS, writes and sends the emails.</li>
          <li>
            Sentry receives error reports, with personal data switched off.
          </li>
        </ul>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-medium">Who can see what</h2>
        <p>
          Other signed-in members see your first name, and nothing more about
          you, on your listings. The owner and the borrower on a loan see each
          other&apos;s first name and the loan details. Anyone, signed in or
          not, can see the name and category of listings that are available.
          The operator can see everything stored, including email addresses.
          People the operator invites to look at the admin screens also see
          members&apos; whole names, listings and loans, but not email
          addresses.
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-medium">What it does not do</h2>
        <p>
          No advertising, no selling of data, and no tracking beyond the
          cookies that keep you signed in.
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-medium">Deletion and questions</h2>
        <p>
          Demo data may be deleted at any time. To have your data deleted, or
          to ask anything, open an issue on the project&apos;s{" "}
          <a
            href={ISSUES_URL}
            className="underline underline-offset-4"
            rel="noreferrer"
          >
            GitHub issues page
          </a>
          . Issues are public, so keep private details out of them.
        </p>
      </section>
    </main>
  );
}
