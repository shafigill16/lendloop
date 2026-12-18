// Checks the repository's documents for things that must not be published, and says what is wrong,
// one line to a problem.
//
//   node scripts/check-docs.mjs [folder] [--words-file <path>] [--all] [--history]
//
// The folder is the repository root by default. By default it reads README.md and every .md file
// under docs/. It always checks for: a run of 64 hex characters, the shape of an AWS access key id
// or of a Resend API key, an email address that is not on example.com, an AWS account id, and a
// README that lacks one of the headings in REQUIRED_HEADINGS.
//
//   --words-file <path>   a list of words the owner must keep out: a plain text file with one word or
//                         phrase to a line, matched without regard to case. The environment variable
//                         CHECK_DOCS_WORDS_FILE does the same. The list is read from outside the
//                         repository and is not kept in it. Without a list no word is checked.
//   --all                 read every file git tracks, not only the documents (binary files and
//                         package-lock.json are skipped)
//   --history             also read the message and the author line of every commit of the current
//                         branch (an author's email address is not checked as an address)
//
// A problem names the file (or the commit) and the rule, never the text it found, so nothing that
// slipped in gets into the log of the check.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "./automation.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The README must have a heading that starts with each of these. The match ignores case and the
// shape of the apostrophe.
export const REQUIRED_HEADINGS = [
  "What it is",
  "Live demo",
  "Architecture",
  "Run it locally",
  "Environment variables",
  "Import the n8n workflows",
  "Security and data minimisation",
  "Reliability",
  "Testing",
  "Deploying",
  "Known limits",
  "What I'd change for production",
];

// Shapes that are secrets or account details. Each is said once to a line.
const FORBIDDEN_SHAPES = [
  [/[0-9a-f]{64}/i, "a run of 64 hex characters, the shape of a signing secret"],
  [/\bAKIA[0-9A-Z]{12,}/, "the shape of an AWS access key id"],
  // A key follows a quote, an equals sign or a space, never a letter or a digit, so words such as
  // `more_reminder_notifications` (which hold re_) are not mistaken for keys.
  [/(?<![A-Za-z0-9])re_[A-Za-z0-9_]{16,}/, "the shape of a Resend API key"],
  [/arn:aws:[A-Za-z0-9-]*:[A-Za-z0-9-]*:\d{12}(?!\d)/, "an AWS account id in an ARN"],
  [/(?<![A-Za-z])account(?:[ _-]?id)?["'`]?\s*[:=]?\s*["'`]?\d{12}(?!\d)/i, "an AWS account id after the word account"],
];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

const normaliseHeading = (text) =>
  text
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A list of words from the lines of a text: one to a line, trimmed, blank lines dropped.
export function parseWords(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

// Reads a words file. Says so when the file is not there, rather than checking nothing.
export function loadWords(file) {
  if (!existsSync(file)) throw new Error("the words file does not exist");
  return parseWords(readFileSync(file, "utf8"));
}

// A word matches without regard to case, from the start of a word (so a plural, or a longer word
// that begins with it, matches too). Spaces in a phrase stand for any run of white space.
const compiled = new Map();
function patternOf(word) {
  let pattern = compiled.get(word);
  if (pattern === undefined) {
    const body = escapeRegExp(word).replace(/\s+/g, "\\s+");
    pattern = new RegExp(`${/^\w/.test(word) ? "\\b" : ""}${body}`, "i");
    compiled.set(word, pattern);
  }
  return pattern;
}

// The problems in the text of one document, as `path:line: what`. An empty list means it is fine.
// `words` is the owner's list. `email` can be switched off for text that holds an address on
// purpose (an author line).
export function checkText(text, file, words = [], { email = true } = {}) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const at = `${file}:${index + 1}:`;
    if (words.some((word) => patternOf(word).test(line))) {
      problems.push(`${at} holds a word from the list that is kept out`);
    }
    for (const [pattern, what] of FORBIDDEN_SHAPES) {
      if (pattern.test(line)) problems.push(`${at} holds ${what}`);
    }
    if (!email) return;
    for (const [address] of line.matchAll(EMAIL)) {
      if (address.slice(address.lastIndexOf("@") + 1).toLowerCase() !== "example.com") {
        problems.push(`${at} holds an email address that is not on example.com`);
      }
    }
  });
  return problems;
}

// The problems with a README's headings: one for each required heading that is not there.
function checkHeadings(text) {
  const headings = text
    .split(/\r?\n/)
    .map((line) => /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line))
    .filter(Boolean)
    .map((match) => normaliseHeading(match[1]));
  return REQUIRED_HEADINGS.filter((required) => !headings.some((heading) => heading.startsWith(normaliseHeading(required)))).map(
    (required) => `README.md: the heading "${required}" is missing`,
  );
}

function markdownFilesUnder(folder) {
  if (!existsSync(folder)) return [];
  const found = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) found.push(...markdownFilesUnder(full));
    else if (entry.name.endsWith(".md")) found.push(full);
  }
  return found;
}

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed: is the folder a git repository?`);
  return result.stdout;
}

// A file with a NUL byte near its start is binary.
const isBinary = (buffer) => buffer.subarray(0, 8000).includes(0);

// The files git tracks, as paths relative to the root with forward slashes.
function trackedFiles(root) {
  return git(root, ["ls-files", "-z"])
    .split("\0")
    .filter((name) => name !== "" && path.posix.basename(name) !== "package-lock.json");
}

// The problems in the message and the author line of every commit of the current branch.
function checkHistory(root, words) {
  const problems = [];
  const log = git(root, ["log", "--format=%H%x1f%an <%ae>%x1f%B%x1e"]);
  let commits = 0;
  for (const record of log.split("\x1e")) {
    if (record.trim() === "") continue;
    const [hash, author, message] = record.replace(/^\n/, "").split("\x1f");
    const label = `commit ${hash.slice(0, 7)}`;
    commits += 1;
    problems.push(...checkText(author, `${label} (author)`, words, { email: false }));
    problems.push(...checkText(message, `${label} (message)`, words));
  }
  return { commits, problems };
}

// Checks a repository folder: README.md and the .md files under docs/, or with `all` every tracked
// text file, and with `history` the commits of the current branch. `words` is the owner's list.
export function checkDocs(root, { words = [], all = false, history = false } = {}) {
  const readme = path.join(root, "README.md");
  if (!existsSync(readme)) return { checked: 0, problems: ["README.md: the file is missing"] };

  const names = all
    ? trackedFiles(root)
    : [readme, ...markdownFilesUnder(path.join(root, "docs")).sort()].map((full) => path.relative(root, full).split(path.sep).join("/"));
  const problems = [];
  let checked = 0;
  for (const name of names) {
    const full = path.join(root, name);
    if (!existsSync(full)) continue;
    const buffer = readFileSync(full);
    if (all && isBinary(buffer)) continue;
    checked += 1;
    const text = buffer.toString("utf8");
    if (name === "README.md") problems.push(...checkHeadings(text));
    problems.push(...checkText(text, name, words));
  }
  let commits = 0;
  if (history) {
    const found = checkHistory(root, words);
    commits = found.commits;
    problems.push(...found.problems);
  }
  return { checked, commits, problems };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

// The options of the command line. Throws a plain message for one that is not understood.
export function parseArgs(args, env = process.env) {
  const options = { folder: undefined, wordsFile: env.CHECK_DOCS_WORDS_FILE || undefined, all: false, history: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--all") options.all = true;
    else if (arg === "--history") options.history = true;
    else if (arg === "--words-file") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error("--words-file needs a path");
      options.wordsFile = next;
      i += 1;
    } else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else if (options.folder === undefined) options.folder = arg;
    else throw new Error("only one folder may be given");
  }
  return options;
}

function main(args) {
  let options;
  let words = [];
  let result;
  try {
    options = parseArgs(args);
    if (options.wordsFile) words = loadWords(path.resolve(options.wordsFile));
    result = checkDocs(options.folder ? path.resolve(options.folder) : DEFAULT_ROOT, { words, all: options.all, history: options.history });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const { checked, commits, problems } = result;
  const summary = `${[options.all ? plural(checked, "file") : plural(checked, "document"), options.history ? plural(commits, "commit") : null]
    .filter(Boolean)
    .join(" and ")} checked`;
  if (problems.length === 0) {
    console.log(summary);
    return 0;
  }
  for (const problem of problems) console.error(problem);
  console.error(`${summary}, ${plural(problems.length, "problem")}`);
  return 1;
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
