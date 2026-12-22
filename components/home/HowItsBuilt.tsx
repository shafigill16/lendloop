import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

// The same words as the README's picture of the system, so a reader who cannot see the image gets
// the same account. A test keeps the two in step.
export const ARCHITECTURE_ALT =
  "LendLoop architecture: a browser talks to the Next.js site on Vercel, to Clerk for sign-in and to Convex for live data. Convex holds the database, the business rules and an outbox. The outbox sends signed webhook calls to Caddy and n8n on one AWS instance. n8n reads from and reports to Convex with signed calls and sends email through Resend. The site reports errors to Sentry with no personal data.";

const STACK = [
  {
    name: "Next.js 16",
    text: "The site on Vercel, with a strict content security policy.",
  },
  {
    name: "Convex",
    text: "The database and every business rule, with a permission check on each function.",
  },
  {
    name: "Clerk",
    text: "Sign-up and sign-in, with session tokens that Convex verifies.",
  },
  {
    name: "n8n",
    text: "Three workflows that send the emails, self-hosted on one AWS instance.",
  },
  {
    name: "Resend",
    text: "Delivers the email from a verified sending domain.",
  },
  {
    name: "Sentry",
    text: "Error reports, with personal data switched off.",
  },
  {
    name: "AWS CDK",
    text: "The server, its disk, backups, alarms and budgets, all as code.",
  },
];

const RELIABILITY = [
  {
    title: "Outbox, not fire-and-forget",
    text: "A notification is saved in the same transaction as the change, then retried on a schedule until it is sent.",
  },
  {
    title: "Signed calls both ways",
    text: "Convex and n8n sign every request, and an unsigned call is refused.",
  },
  {
    title: "One email per event",
    text: "Sending the same event twice still sends one email.",
  },
  {
    title: "An audit trail",
    text: "Admin actions and private-link sign-ins are logged.",
  },
];

export function HowItsBuilt() {
  return (
    <section
      id="how-its-built"
      aria-labelledby="how-its-built-title"
      className="flex scroll-mt-20 flex-col gap-6"
    >
      <div className="flex flex-col gap-2">
        <h2 id="how-its-built-title" className="text-lg font-medium">
          How it&apos;s built
        </h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          A small, production-style system: a web app, a database with its rules
          in code, and an automation server for email.
        </p>
      </div>

      <figure className="flex flex-col gap-2">
        <div className="overflow-x-auto rounded-xl border bg-card p-2">
          {/* An SVG, which next/image would not resize anyway; it is served from public/. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/architecture.svg"
            alt={ARCHITECTURE_ALT}
            width={1280}
            height={770}
            className="h-auto w-full min-w-[56rem]"
          />
        </div>
        <figcaption className="text-sm">
          <a
            href="/architecture.svg"
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-md text-muted-foreground underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            Open full size
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </figcaption>
      </figure>

      <div className="flex flex-col gap-3">
        <h3 className="font-medium">What it runs on</h3>
        <ul role="list" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {STACK.map((item) => (
            <li key={item.name}>
              <Card size="sm" className="h-full">
                <CardHeader>
                  <CardTitle>{item.name}</CardTitle>
                </CardHeader>
                <CardContent className="text-muted-foreground">
                  {item.text}
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex flex-col gap-3">
        <h3 className="font-medium">What keeps it reliable and safe</h3>
        <ul role="list" className="grid gap-3 sm:grid-cols-2">
          {RELIABILITY.map((item) => (
            <li
              key={item.title}
              className="flex flex-col gap-1 rounded-xl p-4 ring-1 ring-foreground/10"
            >
              <p className="text-sm font-medium">{item.title}</p>
              <p className="text-sm text-muted-foreground">{item.text}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
