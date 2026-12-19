// The last-resort page for when the root layout itself breaks. It replaces the whole document, so
// it brings its own html and body, and it shows nothing of the error.
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import GlobalError from "@/app/global-error";
import { ErrorReporter } from "@/components/ErrorReporter";

type Element = ReactElement<Record<string, unknown>>;

// Every element in a React tree that matches, found without drawing it.
function findAll(node: ReactNode, matches: (element: Element) => boolean): Element[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, matches));
  if (typeof node !== "object" || node === null || !("props" in node)) return [];
  const element = node as Element;
  return [
    ...(matches(element) ? [element] : []),
    ...findAll(element.props.children as ReactNode, matches),
  ];
}

const SECRET = "connect ECONNREFUSED 10.0.0.5:3210 (token=abc123)";

describe("the global error page", () => {
  test("brings its own html and body", () => {
    const tree = GlobalError({ error: new Error(SECRET), retry: () => {} }) as Element;
    expect(tree.type).toBe("html");
    expect(tree.props.lang).toBe("en");
    expect(findAll(tree, (element) => element.type === "body")).toHaveLength(1);
    const html = renderToStaticMarkup(tree);
    expect(html).toMatch(/^<html lang="en">.*<body>.*<\/body><\/html>$/);
    expect(html).toContain("Something went wrong.");
  });

  test("hands the error to the reporter, once", () => {
    const error = new Error(SECRET);
    const tree = GlobalError({ error, retry: () => {} });
    const reporters = findAll(tree, (element) => element.type === ErrorReporter);
    expect(reporters).toHaveLength(1);
    expect(reporters[0].props.error).toBe(error);
  });

  test("shows nothing of the error itself", () => {
    const error = Object.assign(new Error(SECRET), { digest: "1234567890" });
    const html = renderToStaticMarkup(GlobalError({ error, retry: () => {} }));
    expect(html).not.toContain("ECONNREFUSED");
    expect(html).not.toContain("abc123");
    expect(html).not.toContain("1234567890");
  });

  test("Try again runs the retry it was given", () => {
    const retry = vi.fn();
    const tree = GlobalError({ error: new Error(SECRET), retry });
    const [tryAgain] = findAll(tree, (element) => element.props.children === "Try again");
    expect(tryAgain).toBeDefined();
    expect(retry).not.toHaveBeenCalled();
    (tryAgain.props.onClick as () => void)();
    expect(retry).toHaveBeenCalledOnce();
  });
});
