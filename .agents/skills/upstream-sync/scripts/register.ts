// @effect-diagnostics nodeBuiltinImport:off - runs as plain `node` from the repo root, where `effect` does not resolve.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { rebrandText, runRebrand } from "../../../../scripts/rucode-rebrand.ts";

export type RegisterDecision = "keep ours" | "adopt theirs" | "adopt theirs, rebuild ours";

export interface RegisterRow {
  feature: string;
  why: string;
  paths: ReadonlyArray<string>;
  counterpart: string;
  decision: RegisterDecision;
  date: string;
  upstreamCommit: string;
}

export class RegisterInputError extends Error {
  override readonly name = "RegisterInputError";
}

export class GitCommandError extends Error {
  override readonly name = "GitCommandError";
}

const SCRIPT_PATH = ".agents/skills/upstream-sync/scripts/register.ts";
export const DEFAULT_REGISTER = "docs/operations/rucode-features.md";
// A first sync lists thousands of commits with file names; the default 1 MiB would truncate it.
const MAX_BUFFER = 256 * 1024 * 1024;
const RECORD_SEPARATOR = "\u001e";

const DECISIONS: ReadonlyArray<RegisterDecision> = [
  "keep ours",
  "adopt theirs",
  "adopt theirs, rebuild ours",
];
const TABLE_HEADER =
  "| Feature | Why | Paths | Upstream counterpart | Decision | Date | Upstream commit |";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT = /^(?:[0-9a-f]{7,40}|-)$/;
const BACKTICKED = /`([^`]+)`/g;
const VENDORED_PREFIX = ".repos/";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function git(
  cwd: string,
  args: ReadonlyArray<string>,
  okStatuses: ReadonlyArray<number> = [0],
) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  });
  const command = `git ${args.join(" ")}`;
  if (result.error) throw new GitCommandError(`${command}: ${result.error.message}`);
  const status = result.status ?? -1;
  if (!okStatuses.includes(status)) {
    throw new GitCommandError(`${command} exited ${status}: ${result.stderr.trim()}`);
  }
  return { status, stdout: result.stdout, stderr: result.stderr };
}

function gitBlob(cwd: string, spec: string): Buffer {
  const result = NodeChildProcess.spawnSync("git", ["cat-file", "blob", spec], {
    cwd,
    maxBuffer: MAX_BUFFER,
  });
  if (result.error) throw new GitCommandError(`git cat-file blob ${spec}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new GitCommandError(
      `git cat-file blob ${spec} exited ${result.status ?? -1}: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout;
}

function lines(text: string): Array<string> {
  return text.split("\n").filter((line) => line.length > 0);
}

export function resolveCommit(cwd: string, ref: string): string {
  return git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).stdout.trim();
}

export function splitCells(line: string): Array<string> {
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

function isRealDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function parseRow(line: string, lineNumber: number): RegisterRow {
  const fail = (problem: string) =>
    new RegisterInputError(`register line ${lineNumber}: ${problem}`);
  if (!line.startsWith("|") || !line.endsWith("|")) throw fail("expected a table row");
  const cells = splitCells(line.slice(1, -1));
  if (cells.length !== 7) throw fail(`expected 7 cells, found ${cells.length}`);
  const [feature, why, pathsCell, counterpart, decision, date, upstreamCommit] = cells as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const paths = Array.from(pathsCell.matchAll(BACKTICKED), (match) => match[1]!.trim());
  if (paths.length === 0) throw fail("a row needs at least one backticked path in Paths");
  if (!DECISIONS.includes(decision as RegisterDecision)) {
    throw fail(`unknown decision "${decision}" (expected ${DECISIONS.join(", ")})`);
  }
  if (!isRealDate(date)) throw fail(`date must be YYYY-MM-DD, found "${date}"`);
  if (!COMMIT.test(upstreamCommit)) {
    throw fail(`upstream commit must be 7-40 hex characters or -, found "${upstreamCommit}"`);
  }
  return {
    feature,
    why,
    paths,
    counterpart,
    decision: decision as RegisterDecision,
    date,
    upstreamCommit,
  };
}

export function parseRegister(text: string): ReadonlyArray<RegisterRow> {
  const all = text.split(/\r?\n/);
  const headerIndex = all.findIndex((line) => line.trim() === TABLE_HEADER);
  if (headerIndex < 0) throw new RegisterInputError(`register has no header row: ${TABLE_HEADER}`);
  const second = all.findIndex(
    (line, index) => index > headerIndex && line.trim() === TABLE_HEADER,
  );
  if (second >= 0) {
    throw new RegisterInputError(`register line ${second + 1}: the header row appears twice`);
  }
  let index = headerIndex + 1;
  if (/^\|[\s:|-]+\|$/.test(all[index]?.trim() ?? "")) index += 1;
  const rows: Array<RegisterRow> = [];
  for (; index < all.length; index += 1) {
    const line = (all[index] ?? "").trim();
    if (!line.startsWith("|")) break;
    rows.push(parseRow(line, index + 1));
  }
  return rows;
}

function decodeLossless(bytes: Buffer): string | undefined {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

export function diffPaths({
  cwd,
  from,
  to,
}: {
  cwd: string;
  from: string;
  to: string;
}): { changed: ReadonlyArray<string>; renameOnly: ReadonlySet<string> } {
  const tokens = git(cwd, ["diff", "--no-renames", "--raw", "-z", from, to, "--"])
    .stdout.split("\0")
    .filter((token) => token.length > 0);

  const changed: Array<string> = [];
  const renameOnly = new Set<string>();
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "register-rebrand-"));
  try {
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      const [oldMode, newMode, , , status] = tokens[index]!.slice(1).split(" ");
      const path = tokens[index + 1]!;
      if (path.startsWith(VENDORED_PREFIX)) continue;
      if (status === "M" && oldMode === newMode) {
        const theirs = decodeLossless(gitBlob(cwd, `${from}:${path}`));
        const ours = decodeLossless(gitBlob(cwd, `${to}:${path}`));
        if (
          theirs !== undefined &&
          ours !== undefined &&
          rebrandText(path, theirs).text === ours &&
          rebrandRewrites(scratch, path, theirs)
        ) {
          renameOnly.add(path);
          continue;
        }
      }
      changed.push(path);
    }
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
  return { changed, renameOnly };
}

// The rebrand skips excluded paths such as `.github/`, and `runRebrand` is the only place that knows which.
function rebrandRewrites(scratch: string, path: string, text: string): boolean {
  const file = NodePath.join(scratch, path);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
  return runRebrand({ root: scratch, files: [path], mode: "apply" }).changed.includes(path);
}

function diffAgainstUpstream(input: { cwd: string; upstream: string }) {
  const { cwd } = input;
  const upstreamSha = resolveCommit(cwd, input.upstream);
  const mergeBase = git(cwd, ["merge-base", "HEAD", upstreamSha]).stdout.trim();
  return { mergeBase, ...diffPaths({ cwd, from: mergeBase, to: "HEAD" }) };
}

/** Paths the fork changed since it diverged from upstream, minus vendored `.repos/` and files that differ only by the RuCode rename. */
export function forkChangedPaths(input: { cwd: string; upstream: string }): ReadonlyArray<string> {
  return diffAgainstUpstream(input).changed;
}

// `*` and `**` skip dotfiles and dot-directories, so a row covering one needs an explicit `.*` or `.dir/**` glob.
export function matchesRow(row: RegisterRow, path: string): boolean {
  return row.paths.some((glob) => NodePath.posix.matchesGlob(path, glob));
}

function matchingRows(rows: ReadonlyArray<RegisterRow>, path: string): Array<RegisterRow> {
  return rows.filter((row) => matchesRow(row, path));
}

// A keep ours row wins an overlap: an adopt theirs glob must not delete code another row keeps.
export function owningRow(rows: ReadonlyArray<RegisterRow>, path: string): RegisterRow | undefined {
  const matching = matchingRows(rows, path);
  return matching.find((row) => row.decision === "keep ours") ?? matching[0];
}

function owners(
  rows: ReadonlyArray<RegisterRow>,
  paths: ReadonlyArray<string>,
): ReadonlyMap<string, RegisterRow | undefined> {
  return new Map(paths.map((path) => [path, owningRow(rows, path)]));
}

export function undecidedPaths(
  rows: ReadonlyArray<RegisterRow>,
  paths: ReadonlyArray<string>,
): ReadonlyArray<{ path: string; rows: ReadonlyArray<RegisterRow> }> {
  return paths.flatMap((path) => {
    const matching = matchingRows(rows, path);
    const decisions = new Set(matching.map((row) => row.decision));
    return decisions.size > 1 && !decisions.has("keep ours") ? [{ path, rows: matching }] : [];
  });
}

export function unregisteredPaths(
  rows: ReadonlyArray<RegisterRow>,
  paths: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return paths.filter((path) => matchingRows(rows, path).length === 0);
}

function trialMergeConflicts(cwd: string, upstreamSha: string): ReadonlyArray<string> {
  const trial = git(
    cwd,
    [
      "-c",
      "core.quotePath=false",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "HEAD",
      upstreamSha,
    ],
    [0, 1],
  );
  return trial.status === 1 ? [...new Set(lines(trial.stdout).slice(1))] : [];
}

function upstreamCommitsTouching(input: {
  cwd: string;
  range: string;
  rows: ReadonlyArray<ReadonlyArray<string>>;
}): ReadonlyArray<number> {
  const log = git(input.cwd, [
    "-c",
    "core.quotePath=false",
    "log",
    "--first-parent",
    "--no-renames",
    "--name-only",
    `--format=${RECORD_SEPARATOR}%H`,
    input.range,
  ]).stdout;
  const commits = log
    .split(RECORD_SEPARATOR)
    .filter((record) => record.trim().length > 0)
    .map((record) => lines(record).slice(1));
  return input.rows.map((rowPaths) => {
    const wanted = new Set(rowPaths);
    return commits.filter((paths) => paths.some((path) => wanted.has(path))).length;
  });
}

export function readRegister(registerPath: string): ReadonlyArray<RegisterRow> {
  let text: string;
  try {
    text = NodeFS.readFileSync(registerPath, "utf8");
  } catch (cause) {
    throw new RegisterInputError(
      `cannot read register ${registerPath}: ${(cause as Error).message}`,
    );
  }
  return parseRegister(text);
}

const USAGE = `Usage:
  node ${SCRIPT_PATH} check  --upstream <ref> [--register <path>]
  node ${SCRIPT_PATH} triage --upstream <ref> [--register <path>]
  node ${SCRIPT_PATH} --help

check   Print every path the fork changed since merge-base(HEAD, upstream) that no
        register row's Paths glob matches, and every one that rows with different
        decisions claim when none of them is keep ours. Vendored .repos/ paths and
        modified files that differ from upstream only by the RuCode rename do not count.
triage  Trial-merge upstream into HEAD without touching the working tree, then print,
        per register row in register order: its decision, how many fork-changed
        paths it covers (a path in several rows counts under its keep ours row, else
        its first), how many first-parent upstream commits touch those paths,
        and its conflicted paths. Then the rename-only conflicts (take upstream's
        side; the rebrand re-applies) and the conflicts no row covers.

--register defaults to ${DEFAULT_REGISTER} under the repository top.

Exit codes: 0 success, 1 a git command failed, 2 bad input or a malformed
register, 3 check found fork-changed paths in no row, or in rows with different
decisions where none is keep ours.`;

function parseCommandArgs(args: ReadonlyArray<string>): { upstream: string; register: string } {
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: { upstream: { type: "string" }, register: { type: "string" } },
    strict: true,
  });
  if (!values.upstream) throw new RegisterInputError("this command needs --upstream <ref>");
  const cwd = process.cwd();
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
  const register = values.register
    ? NodePath.resolve(cwd, values.register)
    : NodePath.join(top, DEFAULT_REGISTER);
  return { upstream: values.upstream, register };
}

function runCheck(args: ReadonlyArray<string>): number {
  const { upstream, register } = parseCommandArgs(args);
  const rows = readRegister(register);
  const paths = forkChangedPaths({ cwd: process.cwd(), upstream });
  const unregistered = unregisteredPaths(rows, paths);
  const undecided = undecidedPaths(rows, paths);
  if (unregistered.length === 0 && undecided.length === 0) {
    console.log(`${paths.length} fork-changed path(s), all covered by a register row`);
    return 0;
  }
  for (const path of unregistered) console.log(path);
  if (unregistered.length > 0) {
    console.log(
      `${unregistered.length} of ${paths.length} fork-changed path(s) match no register row`,
    );
  }
  for (const { path, rows: matching } of undecided) {
    console.log(`${path}: ${matching.map((row) => `${row.feature} (${row.decision})`).join(", ")}`);
  }
  if (undecided.length > 0) {
    console.log(
      `${undecided.length} of ${paths.length} fork-changed path(s) sit in rows that disagree, none keeping ours`,
    );
  }
  return 3;
}

function runTriage(args: ReadonlyArray<string>): number {
  const { upstream, register } = parseCommandArgs(args);
  const rows = readRegister(register);
  const cwd = process.cwd();
  const upstreamSha = resolveCommit(cwd, upstream);
  const { mergeBase, changed, renameOnly } = diffAgainstUpstream({ cwd, upstream: upstreamSha });
  const conflicts = trialMergeConflicts(cwd, upstreamSha);
  const owner = owners(rows, [...new Set([...changed, ...conflicts])]);
  const covered = rows.map((row) => changed.filter((path) => owner.get(path) === row));
  const touching = upstreamCommitsTouching({
    cwd,
    range: `${mergeBase}..${upstreamSha}`,
    rows: covered,
  });

  console.log(`Trial merge of ${upstreamSha} into HEAD: ${conflicts.length} conflicted path(s)`);
  rows.forEach((row, index) => {
    const own = conflicts.filter((path) => owner.get(path) === row);
    console.log(`\n## ${row.feature} (${row.decision})`);
    console.log(`fork-changed paths covered: ${covered[index]!.length}`);
    console.log(`upstream commits touching them: ${touching[index]}`);
    console.log(own.length === 0 ? "conflicts: none" : "conflicts:");
    for (const path of own) console.log(`  ${path}`);
  });

  const mechanical = conflicts.filter((path) => renameOnly.has(path));
  console.log("\n## Rename-only conflicts (take upstream's side; the rebrand re-applies)");
  if (mechanical.length === 0) console.log("none");
  for (const path of mechanical) console.log(`  ${path}`);

  const stray = conflicts.filter((path) => !renameOnly.has(path) && owner.get(path) === undefined);
  console.log("\n## Conflicts in no register row");
  if (stray.length === 0) console.log("none");
  for (const path of stray) console.log(`  ${path}`);
  return 0;
}

function main(argv: ReadonlyArray<string>): number {
  const [command, ...rest] = argv;
  try {
    if (command === "--help" || command === "-h" || rest.includes("--help")) {
      console.log(USAGE);
      return 0;
    }
    if (command === "check") return runCheck(rest);
    if (command === "triage") return runTriage(rest);
    throw new RegisterInputError(
      command === undefined ? "missing command" : `unknown command "${command}"`,
    );
  } catch (error) {
    if (error instanceof GitCommandError) {
      console.error(error.message);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    const inputError =
      error instanceof RegisterInputError ||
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
