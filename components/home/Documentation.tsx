import { ExternalLinkIcon } from "lucide-react";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { DOC_LINKS } from "@/components/home/links";

export function Documentation() {
  return (
    <section aria-labelledby="documentation" className="flex flex-col gap-4">
      <h2 id="documentation" className="text-lg font-medium">
        Documentation
      </h2>
      <ul role="list" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {DOC_LINKS.map((link) => (
          <li key={link.title}>
            <a
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
              className="group/doc block rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <Card
                size="sm"
                className="h-full transition-colors group-hover/doc:bg-muted/60 group-focus-visible/doc:bg-muted/60 motion-reduce:transition-none"
              >
                <CardHeader>
                  <CardTitle className="flex items-center justify-between gap-2">
                    <span>
                      {link.title}
                      <span className="sr-only"> (opens in a new tab)</span>
                    </span>
                    <ExternalLinkIcon
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  </CardTitle>
                  <CardDescription>{link.detail}</CardDescription>
                </CardHeader>
              </Card>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
