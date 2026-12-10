import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { cleanText } from "./text";

describe("cleanText", () => {
  test("hides an address, whichever way it is written into a sentence", () => {
    expect(cleanText("Resend 422 for ada@lendloop.test")).toBe("Resend 422 for [email]");
    expect(cleanText("to <ada@lendloop.test>, bob@lendloop.test; (carol@lendloop.test)")).toBe(
      "to <[email]>, [email]; ([email])",
    );
    expect(cleanText("ada@lendloop.test wrote to ada@lendloop.test")).toBe("[email] wrote to [email]");
  });

  test("leaves text with no address as it is, apart from the trim", () => {
    expect(cleanText("The email service said no")).toBe("The email service said no");
    expect(cleanText("HTTP 503")).toBe("HTTP 503");
    expect(cleanText("  at 10:00 on 2026-12-10 \n")).toBe("at 10:00 on 2026-12-10");
  });

  test("trims, and gives an empty text when there is nothing else", () => {
    expect(cleanText("  \t hello \n ")).toBe("hello");
    expect(cleanText(" \n ")).toBe("");
    expect(cleanText("")).toBe("");
  });

  test("keeps 500 characters and cuts the rest", () => {
    expect(cleanText("x".repeat(500))).toBe("x".repeat(500));
    expect(cleanText("x".repeat(501))).toBe("x".repeat(500));
    expect(cleanText(`  ${"x".repeat(600)}  `)).toBe("x".repeat(500));
  });

  test("hides an address before it cuts, so no piece of one that straddles the cut is left", () => {
    const cut = cleanText(`${"x".repeat(495)} ada@lendloop.test`);

    expect(cut).toHaveLength(500);
    expect(cut).not.toContain("ada");
    expect(cut).not.toContain("@");
  });

  test("a long run with no space in it is dealt with fast, and cut like any other", () => {
    // The pattern that finds addresses takes time that grows with the square of such a run, so only
    // the start of the text is searched. Nothing like this ever comes from n8n, but it could be sent.
    const started = performance.now();
    const unspaced = cleanText("a".repeat(5000));
    const slow = cleanText(`${"a".repeat(50_000)}@${"a".repeat(50_000)}`);
    const elapsed = performance.now() - started;

    expect(unspaced).toBe("a".repeat(500));
    expect(slow).toBe("a".repeat(500));
    expect(elapsed).toBeLessThan(500);
  });

  test("an emoji that the cut splits in two becomes the replacement character", () => {
    // 499 characters and then an emoji, which is two code units: the cut at 500 keeps only the first
    // of them. Convex refuses a string with half of a character in it, as an argument.
    const cut = cleanText(`${"x".repeat(499)}😀`);

    expect(cut).toBe(`${"x".repeat(499)}�`);
    expect(() => encodeURIComponent(cut)).not.toThrow();
  });

  test("an emoji that is whole is kept, and a half that was never part of one is replaced", () => {
    expect(cleanText("sent 😀 to a neighbour")).toBe("sent 😀 to a neighbour");
    expect(cleanText("a\uDC00b")).toBe("a�b");
    expect(cleanText("a\uD83Db")).toBe("a�b");
    // A half in front of a whole one: the half goes, the pair stays.
    expect(cleanText("\uD83D😀")).toBe("�😀");
    expect(cleanText("😀\uDE00")).toBe("😀�");
    for (const text of ["a\uDC00b", "a\uD83Db", "\uD83D😀", "😀\uDE00"]) {
      expect(() => encodeURIComponent(cleanText(text))).not.toThrow();
    }
  });
});

// The pattern that finds an address is written out in the Code nodes of the n8n workflows too, which
// hide an address before they send text to the app. There is one text for it in each place, and this
// holds them to the same one: the nodes cannot import it.
describe("the pattern for an address", () => {
  const read = (relative: string) =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const definitionIn = (code: string) => code.match(/^const EMAIL_LIKE = .+;$/m)?.[0];

  const here = definitionIn(read("./text.ts"));

  test("is written on one line in this module", () => {
    expect(here).toMatch(/^const EMAIL_LIKE = \/.+\/g;$/);
  });

  test.each(["error-reporter", "loan-notification", "overdue-reminders"])(
    "is the same text as in every Code node of the %s workflow that has one",
    (name) => {
      const workflow = JSON.parse(read(`../../n8n/workflows/${name}.json`)) as {
        nodes: Array<{ name: string; parameters?: { jsCode?: string } }>;
      };
      const found = workflow.nodes.flatMap((node) => {
        const definition = definitionIn(node.parameters?.jsCode ?? "");
        return definition === undefined ? [] : [{ node: node.name, definition }];
      });

      expect(found.length).toBeGreaterThan(0);
      for (const { node, definition } of found) {
        expect(definition, node).toBe(here);
      }
    },
  );

  test("the failure report's own node is among them", () => {
    const workflow = JSON.parse(read("../../n8n/workflows/error-reporter.json")) as {
      nodes: Array<{ name: string; parameters?: { jsCode?: string } }>;
    };
    const node = workflow.nodes.find((n) => n.name === "Build failure report");
    expect(definitionIn(node?.parameters?.jsCode ?? "")).toBe(here);
  });
});
