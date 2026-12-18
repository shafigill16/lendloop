// The two pages shown when something goes wrong: a page that is not there, and a page that
// breaks while it is being drawn. Neither asks the server anything.
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import ErrorPage from "@/app/error";
import { ErrorReporter } from "@/components/ErrorReporter";
import NotFoundPage from "@/app/not-found";

// The page as markup, and as the words a person would read in it.
function render(page: ReactElement) {
  const html = renderToStaticMarkup(page);
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return { html, text };
}

// Every element in a React tree that matches, found without drawing it, so a test can reach the
// handler on a button.
function findAll(
  node: ReactNode,
  matches: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, matches));
  if (typeof node !== "object" || node === null || !("props" in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [
    ...(matches(element) ? [element] : []),
    ...findAll(element.props.children as ReactNode, matches),
  ];
}

describe("the not found page", () => {
  test("says the page is not found and leads home", () => {
    const { html, text } = render(<NotFoundPage />);
    expect(text).toContain("Page not found");
    expect(html).toContain('href="/"');
    expect(html).toContain("<main");
  });
});

describe("the error page", () => {
  const SECRET = "connect ECONNREFUSED 10.0.0.5:3210 (token=abc123)";

  test("says something went wrong, offers to try again, and leads home", () => {
    const { html, text } = render(
      <ErrorPage error={new Error(SECRET)} retry={() => {}} />,
    );
    expect(text).toContain("Something went wrong.");
    expect(html).toMatch(/<button[^>]*>\s*Try again\s*<\/button>/);
    expect(html).toContain('href="/"');
    expect(html).toContain("<main");
  });

  // What was thrown can hold addresses, keys or the person's own data: it stays in the console.
  test("shows nothing of the error itself", () => {
    const error = Object.assign(new Error(SECRET), { digest: "1234567890" });
    const { html } = render(<ErrorPage error={error} retry={() => {}} />);
    expect(html).not.toContain("ECONNREFUSED");
    expect(html).not.toContain("abc123");
    expect(html).not.toContain("1234567890");
  });

  // The reporter sends the error to Sentry (only when a DSN is set); the page itself never shows it.
  test("hands the error to the reporter", () => {
    const error = new Error(SECRET);
    const tree = ErrorPage({ error, retry: () => {} });
    const reporters = findAll(tree, (element) => element.type === ErrorReporter);
    expect(reporters).toHaveLength(1);
    expect(reporters[0].props.error).toBe(error);
  });

  test("Try again runs the retry it was given", () => {
    const retry = vi.fn();
    const tree = ErrorPage({ error: new Error(SECRET), retry });
    const [tryAgain] = findAll(
      tree,
      (element) => element.props.children === "Try again",
    );

    expect(tryAgain).toBeDefined();
    expect(retry).not.toHaveBeenCalled();
    (tryAgain.props.onClick as () => void)();
    expect(retry).toHaveBeenCalledOnce();
  });
});
