import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { REQUIRED_HEADINGS, checkDocs, checkText, loadWords, parseArgs, parseWords } from "./check-docs.mjs";

const SCRIPT = fileURLToPath(new URL("./check-docs.mjs", import.meta.url));

// Made-up values, assembled from pieces so that no secret scanner mistakes this file for a leak.
const FAKE_HEX = "ab12".repeat(16);
const FAKE_AWS_KEY = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
const FAKE_RESEND_KEY = "re" + "_" + "abcdefgh12345678abcdef";
const FAKE_ACCOUNT = "123456" + "789012";

// Placeholder words. The check takes its list from outside, and so do these tests: nothing here is
// a real entry of any list.
const WORDS = ["alpha-forbidden", "beta phrase"];

// A README with every required heading and nothing that breaks a rule.
function cleanReadme() {
  return ["# LendLoop", "", ...REQUIRED_HEADINGS.map((heading) => `## ${heading}\n\nSome plain text.\n`)].join("\n");
}

let scratch;
beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "lendloop-docs-"));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function put(relative, content) {
  const full = path.join(scratch, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function git(...args) {
  const result = spawnSync("git", ["-C", scratch, "-c", "user.name=Test Person", "-c", "user.email=test@users.noreply.example", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

// A repository in the scratch folder with the given tracked files and one commit for each message.
function makeRepo(tracked, messages = ["first commit"], author = "Test Person <test@users.noreply.example>") {
  git("init", "-q");
  for (const [name, content] of Object.entries(tracked)) put(name, content);
  git("add", "-A");
  messages.forEach((message) => {
    git("commit", "-q", "--allow-empty", `--author=${author}`, "-m", message);
  });
}

describe("a folder of documents that breaks no rule", () => {
  beforeEach(() => {
    put("README.md", cleanReadme());
    put("docs/deploy.md", "# Deploy\n\nWrite to ops@example.com. Names only.\n");
    put("docs/adr/0001-first.md", "# 1. First\n\nStatus: accepted.\n");
  });

  test("passes, and counts the files it read", () => {
    expect(checkDocs(scratch)).toMatchObject({ checked: 3, problems: [] });
  });

  test("a heading is found whatever its case, and with a curly apostrophe", () => {
    put("README.md", cleanReadme().replace("What I'd change for production", "WHAT I’D CHANGE FOR PRODUCTION"));
    expect(checkDocs(scratch).problems).toEqual([]);
  });

  test("a heading that starts with the required words still counts", () => {
    put("README.md", cleanReadme().replace("## Testing", "## Testing and the checks in CI"));
    expect(checkDocs(scratch).problems).toEqual([]);
  });

  test("reads .md files only", () => {
    put("docs/notes.txt", `a note with ${FAKE_HEX}`);
    expect(checkDocs(scratch)).toMatchObject({ checked: 3, problems: [] });
  });
});

describe("the shape rules", () => {
  test("a 64-character hex string", () => {
    const problems = checkText(`secret: ${FAKE_HEX}`, "docs/x.md");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/x\.md:1: /);
    expect(problems[0]).toContain("64 hex");
  });

  test("a 63-character hex string is not one", () => {
    expect(checkText(FAKE_HEX.slice(1), "docs/x.md")).toEqual([]);
  });

  test("an AWS access key id", () => {
    const problems = checkText(`key ${FAKE_AWS_KEY}`, "docs/x.md");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("AWS access key");
  });

  test("a Resend key", () => {
    const problems = checkText(`key ${FAKE_RESEND_KEY}`, "docs/x.md");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Resend");
  });

  test("a snake_case word that holds re_ is not a Resend key", () => {
    expect(checkText("more_reminder_notifications_enabled and are_reminders_sent", "docs/x.md")).toEqual([]);
  });

  test("an email address that is not on example.com", () => {
    const problems = checkText("write to someone@gmail.com", "docs/x.md");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("email");
  });

  test("an address on a lookalike of example.com is still refused", () => {
    expect(checkText("a@example.com.au and b@notexample.com and c@sub.example.com", "docs/x.md")).toHaveLength(3);
  });

  test("an address on example.com is fine, in any case", () => {
    expect(checkText("ops@example.com and Neighbour.One@EXAMPLE.COM", "docs/x.md")).toEqual([]);
  });

  test("two addresses on one line are two problems", () => {
    expect(checkText("a@gmail.com b@yahoo.com", "docs/x.md")).toHaveLength(2);
  });

  test("an AWS account id in an ARN", () => {
    const problems = checkText(`arn:aws:iam::${FAKE_ACCOUNT}:role/x`, "docs/x.md");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("AWS account id");
  });

  test("an AWS account id after the word account", () => {
    expect(checkText(`the account ${FAKE_ACCOUNT} runs it`, "docs/x.md")).toHaveLength(1);
    expect(checkText(`Account ID: ${FAKE_ACCOUNT}`, "docs/x.md")).toHaveLength(1);
    expect(checkText(`account=${FAKE_ACCOUNT}`, "docs/x.md")).toHaveLength(1);
  });

  test("twelve digits that are not an account id are fine", () => {
    expect(checkText(`order ${FAKE_ACCOUNT} shipped; arn:aws:iam::*:role/x; account ids have 12 digits`, "docs/x.md")).toEqual([]);
  });

  test("a README without a required heading", () => {
    const missing = REQUIRED_HEADINGS[3];
    put("README.md", cleanReadme().replace(`## ${missing}`, "## Something else"));
    const { problems } = checkDocs(scratch);
    expect(problems).toEqual([`README.md: the heading "${missing}" is missing`]);
  });

  test("a heading only counts as a heading at the start of a line", () => {
    const missing = REQUIRED_HEADINGS[0];
    put("README.md", cleanReadme().replace(`## ${missing}`, `text ## ${missing}`));
    expect(checkDocs(scratch).problems).toHaveLength(1);
  });

  test("a folder with no README", () => {
    expect(checkDocs(scratch)).toEqual({ checked: 0, problems: ["README.md: the file is missing"] });
  });
});

describe("the list of words from outside", () => {
  test("with no list, no word rule fires", () => {
    expect(checkText(WORDS.join(" and "), "docs/x.md")).toEqual([]);
    expect(checkText(WORDS.join(" and "), "docs/x.md", [])).toEqual([]);
  });

  test.each(WORDS)("with the list, %s fires", (word) => {
    const problems = checkText(`some text with ${word} in it`, "docs/x.md", WORDS);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/x\.md:1: /);
  });

  test("matching ignores case", () => {
    expect(checkText("ALPHA-Forbidden", "docs/x.md", WORDS)).toHaveLength(1);
    expect(checkText("A Beta PHRASE here", "docs/x.md", WORDS)).toHaveLength(1);
  });

  test("a phrase matches across any run of white space", () => {
    expect(checkText("beta   phrase", "docs/x.md", WORDS)).toHaveLength(1);
  });

  test("a plural or longer word that starts with a listed word matches, one inside another word does not", () => {
    expect(checkText("alpha-forbiddens", "docs/x.md", WORDS)).toHaveLength(1);
    expect(checkText("realpha-forbidden", "docs/x.md", WORDS)).toEqual([]);
  });

  test("characters with a meaning in a pattern are taken as they are", () => {
    expect(checkText("what is left (here)", "docs/x.md", ["a.c", "(here)"])).toHaveLength(1);
    expect(checkText("abc", "docs/x.md", ["a.c"])).toEqual([]);
  });

  test("a line holding two listed words is said once, a word twice on a line once", () => {
    expect(checkText("alpha-forbidden and beta phrase and alpha-forbidden", "docs/x.md", WORDS)).toHaveLength(1);
  });

  test("a problem never says the word", () => {
    const said = checkText("alpha-forbidden", "docs/x.md", WORDS).join("\n");
    expect(said).not.toMatch(/alpha/i);
  });

  test("parseWords keeps one trimmed word to a line and drops blank lines", () => {
    expect(parseWords("  alpha-forbidden \r\n\nbeta phrase\n   \n")).toEqual(WORDS);
  });

  test("loadWords reads a file, and says when it is not there", () => {
    put("words.txt", WORDS.join("\n"));
    expect(loadWords(path.join(scratch, "words.txt"))).toEqual(WORDS);
    expect(() => loadWords(path.join(scratch, "missing.txt"))).toThrow("does not exist");
  });

  test("in a folder of documents, the list applies to the README and to docs", () => {
    put("README.md", `${cleanReadme()}\nalpha-forbidden\n`);
    put("docs/deploy.md", "# Deploy\n\nBETA phrase\n");
    put("src/code.js", "// alpha-forbidden\n");
    const { problems } = checkDocs(scratch, { words: WORDS });
    expect(problems).toHaveLength(2);
    expect(problems.some((p) => p.startsWith("README.md:"))).toBe(true);
    expect(problems.some((p) => p.startsWith("docs/deploy.md:"))).toBe(true);
  });
});

describe("--all: every tracked text file", () => {
  test("applies the list and the shape rules to a code file, and skips what it should", () => {
    put("README.md", cleanReadme());
    makeRepo({
      "README.md": cleanReadme(),
      "src/code.js": "// alpha-forbidden\nconst key = '" + FAKE_HEX + "';\n",
      "package-lock.json": `{"x": "alpha-forbidden ${FAKE_HEX}"}`,
      "image.bin": Buffer.concat([Buffer.from("alpha-forbidden "), Buffer.from([0, 1, 2])]),
    });
    put("untracked.js", "// alpha-forbidden\n");
    const { checked, problems } = checkDocs(scratch, { words: WORDS, all: true });
    expect(checked).toBe(2);
    expect(problems).toHaveLength(2);
    expect(problems.every((p) => p.startsWith("src/code.js:"))).toBe(true);
    expect(problems.join("\n")).not.toContain(FAKE_HEX);
  });

  test("without --all the same code file is not read", () => {
    makeRepo({ "README.md": cleanReadme(), "src/code.js": "// alpha-forbidden\n" });
    expect(checkDocs(scratch, { words: WORDS }).problems).toEqual([]);
  });

  test("without a list only the shape rules run", () => {
    makeRepo({ "README.md": cleanReadme(), "src/code.js": "// alpha-forbidden\n" });
    expect(checkDocs(scratch, { all: true }).problems).toEqual([]);
  });

  test("a file that is tracked but no longer there is skipped", () => {
    makeRepo({ "README.md": cleanReadme(), "gone.js": "x" });
    rmSync(path.join(scratch, "gone.js"));
    expect(checkDocs(scratch, { all: true })).toMatchObject({ checked: 1, problems: [] });
  });
});

describe("--history: commit messages and author lines", () => {
  test("applies the list and the shape rules to every commit message", () => {
    makeRepo({ "README.md": cleanReadme() }, ["fine one", "mentions Alpha-Forbidden here", `holds ${FAKE_HEX}`, "last one"]);
    const { commits, problems } = checkDocs(scratch, { words: WORDS, history: true });
    expect(commits).toBe(4);
    expect(problems).toHaveLength(2);
    expect(problems.every((p) => /^commit [0-9a-f]{7} \(message\):1: /.test(p))).toBe(true);
    expect(problems.join("\n")).not.toContain(FAKE_HEX);
  });

  test("applies the list to the author line", () => {
    makeRepo({ "README.md": cleanReadme() }, ["fine"], "Beta Phrase Person <someone@users.noreply.example>");
    const { problems } = checkDocs(scratch, { words: WORDS, history: true });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/\(author\)/);
  });

  test("an author's email address is not checked as an address, a message's is", () => {
    makeRepo({ "README.md": cleanReadme() }, ["write to someone@gmail.com"], "Test Person <person@users.noreply.example>");
    const { problems } = checkDocs(scratch, { history: true });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/\(message\)/);
  });

  test("without --history the commits are not read", () => {
    makeRepo({ "README.md": cleanReadme() }, ["alpha-forbidden"]);
    expect(checkDocs(scratch, { words: WORDS }).problems).toEqual([]);
  });

  test("a message with more than one line names the line", () => {
    makeRepo({ "README.md": cleanReadme() }, ["subject\n\nbody with beta phrase in it"]);
    const { problems } = checkDocs(scratch, { words: WORDS, history: true });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/\(message\):3: /);
  });
});

describe("the options", () => {
  test("a folder, a words file, --all and --history", () => {
    expect(parseArgs(["some/dir", "--words-file", "w.txt", "--all", "--history"], {})).toEqual({
      folder: "some/dir",
      wordsFile: "w.txt",
      all: true,
      history: true,
    });
  });

  test("the words file may come from the environment, and the option wins", () => {
    expect(parseArgs([], { CHECK_DOCS_WORDS_FILE: "env.txt" }).wordsFile).toBe("env.txt");
    expect(parseArgs(["--words-file", "arg.txt"], { CHECK_DOCS_WORDS_FILE: "env.txt" }).wordsFile).toBe("arg.txt");
    expect(parseArgs([], {}).wordsFile).toBeUndefined();
  });

  test("an option that is not understood is refused", () => {
    expect(() => parseArgs(["--nope"], {})).toThrow("unknown option");
    expect(() => parseArgs(["--words-file"], {})).toThrow("needs a path");
    expect(() => parseArgs(["a", "b"], {})).toThrow("only one folder");
  });
});

describe("the command", () => {
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, CHECK_DOCS_WORDS_FILE: "", ...env } });

  beforeEach(() => {
    put("README.md", cleanReadme());
  });

  test("exits 0 and says how many files it read", () => {
    const result = run([scratch]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("1 document checked");
  });

  test("exits 1 and lists one line per problem, without the text found", () => {
    put("docs/adr/0002-x.md", `an alpha-forbidden\n${FAKE_HEX}\n`);
    put("words.txt", WORDS.join("\n"));
    const result = run([scratch, "--words-file", path.join(scratch, "words.txt")]);
    expect(result.status).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines[0]).toMatch(/^docs\/adr\/0002-x\.md:1: /);
    expect(lines[1]).toMatch(/^docs\/adr\/0002-x\.md:2: /);
    expect(lines[2]).toContain("2 problems");
    expect(result.stderr).not.toContain(FAKE_HEX);
    expect(result.stderr).not.toMatch(/alpha/i);
  });

  test("without a words file no word is checked", () => {
    put("docs/x.md", "alpha-forbidden and beta phrase\n");
    expect(run([scratch]).status).toBe(0);
  });

  test("the words file may be named in the environment", () => {
    put("docs/x.md", "alpha-forbidden\n");
    put("words.txt", WORDS.join("\n"));
    const result = run([scratch], { CHECK_DOCS_WORDS_FILE: path.join(scratch, "words.txt") });
    expect(result.status).toBe(1);
  });

  test("a words file that does not exist exits 2", () => {
    const result = run([scratch, "--words-file", path.join(scratch, "missing.txt")]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("does not exist");
  });

  test("--all and --history count files and commits", () => {
    makeRepo({ "README.md": cleanReadme(), "src/a.js": "x" }, ["one", "two"]);
    const result = run([scratch, "--all", "--history"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 files and 2 commits checked");
  });

  test("--history outside a repository exits 2", () => {
    const result = run([scratch, "--history"]);
    expect(result.status).toBe(2);
  });
});
