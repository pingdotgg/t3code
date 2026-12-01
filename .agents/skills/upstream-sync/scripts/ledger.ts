// @effect-diagnostics nodeBuiltinImport:off - runs as plain `node` from the repo root, where `effect` does not resolve.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

export type LedgerTag = "security" | "bugfix" | "feature" | "maintenance";
export type RuCodeFlag = "conflict" | "overlap" | "";

export interface LedgerRow {
  pr: number | null;
  commit: string;
  tag: LedgerTag;
  rucode: RuCodeFlag;
  decision: "take" | "skip";
  reason: string;
  title: string;
}

export interface Ledger {
  date: string;
  upstreamSha: string;
  intoRef: string;
  intoSha: string;
  sinceSha: string;
  rows: ReadonlyArray<LedgerRow>;
}

export class LedgerInputError extends Error {
  override readonly name = "LedgerInputError";
}

export class GitCommandError extends Error {
  override readonly name = "GitCommandError";
}

export class RevertConflictError extends Error {
  override readonly name = "RevertConflictError";
  readonly pr: number | null;
  readonly commit: string;
  readonly paths: ReadonlyArray<string>;
  readonly messagePath: string;

  constructor(input: {
    message: string;
    pr: number | null;
    commit: string;
    paths: ReadonlyArray<string>;
    messagePath: string;
  }) {
    super(input.message);
    this.pr = input.pr;
    this.commit = input.commit;
    this.paths = input.paths;
    this.messagePath = input.messagePath;
  }
}

const SCRIPT_PATH = ".agents/skills/upstream-sync/scripts/ledger.ts";
const LEDGER_DIR = ".agents/skills/upstream-sync/ledger";
const TRAILER_KEY = "Upstream-Sync-Skip";
// A 2000-commit range with file names is a few MB; the default 1 MiB would truncate it.
const MAX_BUFFER = 256 * 1024 * 1024;
const RECORD_SEPARATOR = "\u001e";
const UNIT_SEPARATOR = "\u001f";

const TAGS: ReadonlyArray<LedgerTag> = ["security", "bugfix", "feature", "maintenance"];
const FLAGS: ReadonlyArray<RuCodeFlag> = ["conflict", "overlap", ""];
const PULL_REQUEST_NUMBER = /\(#(\d+)\)\s*$/;
const CONVENTIONAL_TYPE = /^([a-z]+)(?:\([^)]*\))?!?:/i;
const SECURITY_KEYWORD =
  /\bsecurity\b|\bCVE-\d{4}-\d+|\bGHSA-|vulnerab|\bXSS\b|\bCSRF\b|\binjection/i;
const SHA = /^[0-9a-f]{40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TABLE_HEADER = "| PR | Commit | Tag | RuCode | Decision | Reason | Title |";
const TABLE_DIVIDER = "| --- | --- | --- | --- | --- | --- | --- |";

function git(cwd: string, args: ReadonlyArray<string>, okStatuses: ReadonlyArray<number> = [0]) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  });
  const command = `git ${args.join(" ")}`;
  if (result.error) throw new GitCommandError(`${command}: ${result.error.message}`);
  const status = result.status ?? -1;
  if (!okStatuses.includes(status)) {
    // git prints some failures ("nothing to commit") on stdout, so stderr alone can be empty.
    const detail = [result.stderr, result.stdout]
      .map((text) => text.trim())
      .filter((text) => text.length > 0)
      .join("\n");
    throw new GitCommandError(`${command} exited ${status}: ${detail}`);
  }
  return { status, stdout: result.stdout, stderr: result.stderr };
}

function lines(text: string): Array<string> {
  return text.split("\n").filter((line) => line.length > 0);
}

function resolveCommit(cwd: string, ref: string): string {
  return git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).stdout.trim();
}

export function classifySubject(subject: string): { pr: number | null; tag: LedgerTag } {
  const prMatch = PULL_REQUEST_NUMBER.exec(subject);
  const pr = prMatch ? Number(prMatch[1]) : null;
  if (SECURITY_KEYWORD.test(subject)) return { pr, tag: "security" };
  const type = CONVENTIONAL_TYPE.exec(subject)?.[1]?.toLowerCase();
  if (type === "feat") return { pr, tag: "feature" };
  if (type === "fix" || type === "perf" || type === "revert") return { pr, tag: "bugfix" };
  return { pr, tag: "maintenance" };
}

function summarizeRows(rows: ReadonlyArray<LedgerRow>): string {
  const count = (predicate: (row: LedgerRow) => boolean) => rows.filter(predicate).length;
  const tags = TAGS.map((tag) => `${tag} ${count((row) => row.tag === tag)}`).join(", ");
  const conflict = count((row) => row.rucode === "conflict");
  const overlap = count((row) => row.rucode === "overlap");
  return `${rows.length} (${tags}); conflict ${conflict}, overlap ${overlap}`;
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|");
}

function rowLabel(row: LedgerRow): string {
  return row.pr === null ? row.commit.slice(0, 10) : `#${row.pr}`;
}

export function renderLedger(ledger: Ledger): string {
  const rows = ledger.rows.map((row) => {
    const cells = [
      row.pr === null ? "-" : `#${row.pr}`,
      row.commit,
      row.tag,
      row.rucode,
      row.decision,
      escapeCell(row.reason),
      escapeCell(row.title),
    ];
    return `| ${cells.join(" | ")} |`;
  });
  return [
    `# Upstream sync ${ledger.date}`,
    "",
    `- Upstream: pingdotgg/t3code main at ${ledger.upstreamSha}`,
    `- Into: ${ledger.intoRef} at ${ledger.intoSha}`,
    `- Since: ${ledger.sinceSha}`,
    `- Commits: ${summarizeRows(ledger.rows)}`,
    "",
    TABLE_HEADER,
    TABLE_DIVIDER,
    ...rows,
    "",
  ].join("\n");
}

function splitRow(line: string): Array<string> {
  const cells: Array<string> = [];
  let current = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\" && line[index + 1] === "|") {
      current += "|";
      index += 1;
    } else if (char === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseRow(line: string, lineNumber: number): LedgerRow {
  const fail = (problem: string) => new LedgerInputError(`ledger line ${lineNumber}: ${problem}`);
  if (!line.startsWith("|") || !line.endsWith("|")) throw fail("expected a table row");
  const cells = splitRow(line.slice(1, -1));
  if (cells.length !== 7) throw fail(`expected 7 cells, found ${cells.length}`);
  const [prCell, commit, tag, rucode, decision, reason, title] = cells as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  let pr: number | null = null;
  if (prCell !== "-") {
    const prMatch = /^#(\d+)$/.exec(prCell);
    if (!prMatch) throw fail(`PR must be #N or -, found "${prCell}"`);
    pr = Number(prMatch[1]);
  }
  if (!SHA.test(commit)) throw fail(`commit must be a full 40-character sha, found "${commit}"`);
  if (!TAGS.includes(tag as LedgerTag)) throw fail(`unknown tag "${tag}"`);
  if (!FLAGS.includes(rucode as RuCodeFlag)) throw fail(`unknown RuCode flag "${rucode}"`);
  if (decision !== "take" && decision !== "skip") {
    throw fail(`unknown decision "${decision}" (expected take or skip)`);
  }
  return {
    pr,
    commit,
    tag: tag as LedgerTag,
    rucode: rucode as RuCodeFlag,
    decision,
    reason,
    title,
  };
}

export function parseLedger(text: string): Ledger {
  const all = text.split(/\r?\n/);
  let index = 0;
  const next = (expected: string): { line: string; lineNumber: number } => {
    while (index < all.length && all[index]?.trim() === "") index += 1;
    if (index >= all.length) throw new LedgerInputError(`ledger ended before ${expected}`);
    const line = all[index] ?? "";
    index += 1;
    return { line, lineNumber: index };
  };
  const field = (expected: string, pattern: RegExp): RegExpExecArray => {
    const { line, lineNumber } = next(expected);
    const match = pattern.exec(line);
    if (!match) throw new LedgerInputError(`ledger line ${lineNumber}: expected ${expected}`);
    return match;
  };

  const date = field("# Upstream sync YYYY-MM-DD", /^# Upstream sync (\d{4}-\d{2}-\d{2})$/)[1]!;
  const upstreamSha = field(
    "- Upstream: pingdotgg/t3code main at <sha>",
    /^- Upstream: pingdotgg\/t3code main at ([0-9a-f]{40})$/,
  )[1]!;
  const into = field("- Into: <ref> at <sha>", /^- Into: (\S+) at ([0-9a-f]{40})$/);
  const sinceSha = field("- Since: <sha>", /^- Since: ([0-9a-f]{40})$/)[1]!;
  field("- Commits: ...", /^- Commits: /);
  field("the table header", new RegExp(`^${escapeRegExp(TABLE_HEADER)}$`));
  field("the table divider", new RegExp(`^${escapeRegExp(TABLE_DIVIDER)}$`));

  const rows: Array<LedgerRow> = [];
  for (; index < all.length; index += 1) {
    const line = all[index] ?? "";
    if (!line.startsWith("|")) break;
    rows.push(parseRow(line.trimEnd(), index + 1));
  }
  return { date, upstreamSha, intoRef: into[1]!, intoSha: into[2]!, sinceSha, rows };
}

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function draftLedger(input: {
  cwd: string;
  into: string;
  upstream: string;
  date: string;
}): Ledger | null {
  const { cwd } = input;
  const upstreamSha = resolveCommit(cwd, input.upstream);
  const intoSha = resolveCommit(cwd, input.into);
  const sinceSha = git(cwd, ["merge-base", intoSha, upstreamSha]).stdout.trim();
  if (sinceSha === upstreamSha) return null;

  // --no-renames lists a renamed file under its old and new path, so a rename away from a
  // conflicted or RuCode-changed path still flags the commit.
  const log = git(cwd, [
    "log",
    "--first-parent",
    "--reverse",
    "--no-renames",
    "--name-only",
    `--format=${RECORD_SEPARATOR}%H${UNIT_SEPARATOR}%s`,
    `${sinceSha}..${upstreamSha}`,
  ]).stdout;
  const rucodeChanged = new Set(
    lines(git(cwd, ["diff", "--no-renames", "--name-only", sinceSha, intoSha]).stdout),
  );
  const trial = git(
    cwd,
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", intoSha, upstreamSha],
    [0, 1],
  );
  const conflicted = new Set(trial.status === 1 ? lines(trial.stdout).slice(1) : []);

  const rows = log
    .split(RECORD_SEPARATOR)
    .filter((record) => record.trim().length > 0)
    .map((record): LedgerRow => {
      const [header = "", ...paths] = lines(record);
      const [commit = "", title = ""] = header.split(UNIT_SEPARATOR);
      const { pr, tag } = classifySubject(title);
      const rucode: RuCodeFlag = paths.some((path) => conflicted.has(path))
        ? "conflict"
        : paths.some((path) => rucodeChanged.has(path))
          ? "overlap"
          : "";
      return { pr, commit, tag, rucode, decision: "take", reason: "", title };
    });

  return { date: input.date, upstreamSha, intoRef: input.into, intoSha, sinceSha, rows };
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function revertMessage(row: LedgerRow, date: string, nothingToRevert: boolean): string {
  const note = nothingToRevert ? "Already undone, nothing to revert.\n\n" : "";
  return `revert: skip upstream ${rowLabel(row)} from sync ${date}\n\n${row.reason}\n\n${note}${TRAILER_KEY}: ${row.commit}\n`;
}

export function revertSkipped(input: { cwd: string; ledgerPath: string }): {
  reverted: number;
  alreadyDone: number;
  alreadyUndone: ReadonlyArray<string>;
} {
  const { cwd } = input;
  const ledgerPath = NodePath.resolve(cwd, input.ledgerPath);
  let text: string;
  try {
    text = NodeFS.readFileSync(ledgerPath, "utf8");
  } catch (cause) {
    throw new LedgerInputError(`cannot read ledger ${ledgerPath}: ${(cause as Error).message}`);
  }
  const ledger = parseLedger(text);
  const skips = ledger.rows.filter((row) => row.decision === "skip");
  const unexplained = skips.find((row) => row.reason.trim() === "");
  if (unexplained) {
    throw new LedgerInputError(
      `upstream ${rowLabel(unexplained)} is marked skip without a reason; add the reason to the ledger row first`,
    );
  }

  const top = NodeFS.realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim());
  const ledgerFromTop = NodePath.relative(top, NodeFS.realpathSync(ledgerPath));
  const insideRepo = !ledgerFromTop.startsWith("..") && !NodePath.isAbsolute(ledgerFromTop);
  const pathspec = insideRepo ? [":(top)", `:(top,literal,exclude)${ledgerFromTop}`] : [":(top)"];
  const dirty = git(cwd, ["status", "--porcelain", "--untracked-files=all", "--", ...pathspec]);
  if (dirty.stdout.trim().length > 0) {
    throw new LedgerInputError(
      `the working tree has uncommitted changes; commit or stash them first:\n${dirty.stdout.trimEnd()}`,
    );
  }
  const merged = git(cwd, ["merge-base", "--is-ancestor", ledger.upstreamSha, "HEAD"], [0, 1]);
  if (merged.status !== 0) {
    throw new LedgerInputError(
      `upstream ${ledger.upstreamSha} is not merged into HEAD yet; merge it before reverting skips`,
    );
  }

  const done = new Set(
    lines(
      git(cwd, [
        "log",
        `--format=%(trailers:key=${TRAILER_KEY},valueonly)`,
        `${ledger.upstreamSha}..HEAD`,
      ]).stdout,
    ).map((value) => value.trim()),
  );
  const messagePath = NodePath.resolve(
    cwd,
    git(cwd, ["rev-parse", "--git-path", "UPSTREAM_SYNC_MSG"]).stdout.trim(),
  );

  let reverted = 0;
  let alreadyDone = 0;
  const alreadyUndone: Array<string> = [];
  let ledgerUnstaged = !insideRepo;
  for (const row of skips.toReversed()) {
    if (done.has(row.commit)) {
      alreadyDone += 1;
      continue;
    }
    if (!ledgerUnstaged) {
      // `git commit` takes the whole index, so a ledger the person already staged would land in the first revert commit.
      const ledgerSpec = `:(top,literal)${ledgerFromTop}`;
      if (git(cwd, ["diff", "--cached", "--quiet", "--", ledgerSpec], [0, 1]).status === 1) {
        git(cwd, ["restore", "--staged", "--", ledgerSpec]);
      }
      ledgerUnstaged = true;
    }
    NodeFS.writeFileSync(messagePath, revertMessage(row, ledger.date, false));
    const parents = git(cwd, ["rev-list", "--parents", "-n", "1", row.commit]).stdout.trim();
    const mainline = parents.split(" ").length > 2 ? ["-m", "1"] : [];
    const revert = git(cwd, ["revert", "--no-commit", ...mainline, row.commit], [0, 1]);
    if (revert.status !== 0) {
      const paths = git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"])
        .stdout.split("\0")
        .filter((path) => path.length > 0);
      if (paths.length === 0) {
        const detail = [revert.stderr, revert.stdout]
          .map((text) => text.trim())
          .join(" ")
          .trim();
        throw new GitCommandError(`git revert ${row.commit} failed: ${detail}`);
      }
      const ledgerArg = insideRepo ? ledgerFromTop : ledgerPath;
      throw new RevertConflictError({
        message: [
          `Reverting skipped upstream ${rowLabel(row)} (${row.commit}) stopped on a conflict in:`,
          ...paths.map((path) => `  ${path}`),
          "Resolve those files, then run from the repository root:",
          `  git add -- ${paths.map(shellQuote).join(" ")}`,
          `  git commit -F ${shellQuote(messagePath)}`,
          `  node ${SCRIPT_PATH} revert --ledger ${shellQuote(ledgerArg)}`,
        ].join("\n"),
        pr: row.pr,
        commit: row.commit,
        paths,
        messagePath,
      });
    }
    if (git(cwd, ["diff", "--cached", "--quiet"], [0, 1]).status === 0) {
      // An empty revert still leaves REVERT_HEAD set; the trailer commit records the row as handled.
      git(cwd, ["revert", "--quit"]);
      NodeFS.writeFileSync(messagePath, revertMessage(row, ledger.date, true));
      git(cwd, ["commit", "--allow-empty", "-F", messagePath]);
      alreadyUndone.push(rowLabel(row));
      continue;
    }
    git(cwd, ["commit", "-F", messagePath]);
    reverted += 1;
  }
  return { reverted, alreadyDone, alreadyUndone };
}

const USAGE = `Usage:
  node ${SCRIPT_PATH} draft --into <ref> --upstream <ref> [--date YYYY-MM-DD]
  node ${SCRIPT_PATH} revert --ledger <path>
  node ${SCRIPT_PATH} --help

draft   Write ${LEDGER_DIR}/<date>.md listing every first-parent upstream
        commit in merge-base(into, upstream)..upstream, oldest first, each tagged
        security, bugfix, feature or maintenance, flagged conflict or overlap
        against a trial merge, and marked take. The date defaults to today.
        Writes nothing and prints "already up to date" when upstream is
        already merged into the target ref.
revert  Revert every skip row in the ledger, newest first, one commit each,
        with the row's reason and an ${TRAILER_KEY}: <sha> trailer. Rows whose
        trailer is already on HEAD are skipped, so re-run it after finishing
        a conflicted revert by hand. A revert that changes nothing (already
        undone) is recorded with an empty commit carrying the same trailer.

Exit codes: 0 success, 1 a git command failed, 2 bad input or refused,
3 a revert stopped on a conflict.`;

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function runDraft(args: ReadonlyArray<string>): number {
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: {
      into: { type: "string" },
      upstream: { type: "string" },
      date: { type: "string" },
    },
    strict: true,
  });
  if (!values.into || !values.upstream) {
    throw new LedgerInputError("draft needs --into <ref> and --upstream <ref>");
  }
  const date = values.date ?? today();
  if (!DATE.test(date)) throw new LedgerInputError(`--date must be YYYY-MM-DD, got "${date}"`);
  const cwd = process.cwd();
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
  const target = NodePath.join(top, LEDGER_DIR, `${date}.md`);
  if (NodeFS.existsSync(target)) {
    throw new LedgerInputError(`a ledger for ${date} already exists: ${target}`);
  }
  const ledger = draftLedger({ cwd, into: values.into, upstream: values.upstream, date });
  if (ledger === null) {
    console.log("already up to date");
    return 0;
  }
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, renderLedger(ledger), { flag: "wx" });
  console.log(NodePath.relative(cwd, target) || target);
  console.log(`Commits: ${summarizeRows(ledger.rows)}`);
  return 0;
}

function runRevert(args: ReadonlyArray<string>): number {
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: { ledger: { type: "string" } },
    strict: true,
  });
  if (!values.ledger) throw new LedgerInputError("revert needs --ledger <path>");
  const result = revertSkipped({ cwd: process.cwd(), ledgerPath: values.ledger });
  console.log(`reverted ${result.reverted}, already done ${result.alreadyDone}`);
  for (const label of result.alreadyUndone) {
    console.log(
      `upstream ${label}: already undone, nothing to revert (recorded with an empty commit)`,
    );
  }
  return 0;
}

function main(argv: ReadonlyArray<string>): number {
  const [command, ...rest] = argv;
  try {
    if (command === "--help" || command === "-h" || rest.includes("--help")) {
      console.log(USAGE);
      return 0;
    }
    if (command === "draft") return runDraft(rest);
    if (command === "revert") return runRevert(rest);
    throw new LedgerInputError(
      command === undefined ? "missing command" : `unknown command "${command}"`,
    );
  } catch (error) {
    if (error instanceof RevertConflictError) {
      console.error(error.message);
      return 3;
    }
    if (error instanceof GitCommandError) {
      console.error(error.message);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    const inputError =
      error instanceof LedgerInputError ||
      (error instanceof TypeError &&
        "code" in error &&
        String(error.code).startsWith("ERR_PARSE_ARGS"));
    if (!inputError) throw error;
    console.error(`${message}\n\n${USAGE}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
