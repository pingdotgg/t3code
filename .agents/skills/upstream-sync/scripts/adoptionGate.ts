// @effect-diagnostics nodeBuiltinImport:off - runs as plain `node` from the repo root, where `effect` does not resolve.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  DEFAULT_REGISTER,
  diffPaths,
  forkChangedPaths,
  git,
  GitCommandError,
  owningRow,
  parseRegister,
  readRegister,
  RegisterInputError,
  resolveCommit,
  splitCells,
  undecidedPaths,
  unregisteredPaths,
} from "./register.ts";

export const EXCEPTIONS_HEADER = "| Row | Paths | Behavior check | Reason | Date |";

export interface ExceptionRow {
  row: string;
  paths: readonly string[];
  behaviorChecks: readonly string[];
  reason: string;
  date: string;
}

export type GateStatus = "pass" | "fail" | "exception";

export interface GateItem {
  id: string;
  status: GateStatus;
  row?: string;
  via?: "row-updated" | "identity-only" | "exception" | "none";
  detail: string;
}

export interface GateReport {
  head: string;
  base: string;
  upstreamPin: string;
  status: "pass" | "fail";
  items: readonly GateItem[];
}

const DIVIDER = /^\|(?:\s*:?-+:?\s*\|){5}$/;

function backtickedPaths(cell: string): string[] {
  return Array.from(cell.matchAll(/`([^`]+)`/g), (match) => match[1]!.trim()).filter(Boolean);
}

export function parseExceptions(text: string): readonly ExceptionRow[] {
  const lines = text.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line.trim() === EXCEPTIONS_HEADER);
  if (headerIndex < 0) return [];

  let index = headerIndex + 1;
  if (DIVIDER.test(lines[index]?.trim() ?? "")) index += 1;
  const exceptions: ExceptionRow[] = [];
  for (; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line.startsWith("|")) break;
    const fail = (problem: string) =>
      new RegisterInputError(`register line ${index + 1}: ${problem}`);
    if (!line.endsWith("|")) throw fail("expected an exception table row");
    const cells = splitCells(line.slice(1, -1));
    if (cells.length !== 5) throw fail(`expected 5 exception cells, found ${cells.length}`);
    const [row, pathsCell, behaviorCell, reason, date] = cells as [
      string,
      string,
      string,
      string,
      string,
    ];
    const paths = backtickedPaths(pathsCell);
    const behaviorChecks = backtickedPaths(behaviorCell);
    if (paths.length === 0) throw fail("an exception needs at least one backticked path in Paths");
    if (behaviorChecks.length === 0) {
      throw fail("an exception needs at least one backticked path in Behavior check");
    }
    if (!reason) throw fail("an exception needs a Reason");
    const timestamp = Date.parse(`${date}T00:00:00Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      Number.isNaN(timestamp) ||
      new Date(timestamp).toISOString().slice(0, 10) !== date
    ) {
      throw fail(`date must be YYYY-MM-DD, found "${date}"`);
    }
    exceptions.push({ row, paths, behaviorChecks, reason, date });
  }
  return exceptions;
}

function readExceptions(register: string): readonly ExceptionRow[] {
  let text: string;
  try {
    text = NodeFS.readFileSync(register, "utf8");
  } catch (error) {
    throw new RegisterInputError(`cannot read register ${register}: ${(error as Error).message}`);
  }
  return parseExceptions(text);
}

function readBaseRegister(top: string, base: string, register: string) {
  const relative = NodePath.relative(top, register).split(NodePath.sep).join("/");
  let text: string;
  try {
    text = git(top, ["show", `${base}:${relative}`]).stdout;
  } catch (error) {
    if (!(error instanceof GitCommandError)) throw error;
    throw new RegisterInputError("register is missing at base");
  }
  return parseRegister(text);
}

function singleLine(text: string): string {
  return text.replaceAll("\r", "\\r").replaceAll("\n", "\\n");
}

function pathCheck(
  id: string,
  paths: readonly string[],
  success: string,
  failure: string,
): GateItem {
  if (paths.length === 0) return { id, status: "pass", detail: success };
  const sample = paths.slice(0, 20).map(singleLine).join(", ");
  return { id, status: "fail", detail: `${paths.length} ${failure}: ${sample}` };
}

function exceptionResult(
  cwd: string,
  feature: string,
  path: string,
  exceptions: readonly ExceptionRow[],
): Pick<GateItem, "status" | "via" | "detail"> {
  let missingCheck: string | undefined;
  for (const exception of exceptions) {
    if (
      exception.row !== feature ||
      !exception.paths.some((glob) => NodePath.posix.matchesGlob(path, glob))
    )
      continue;
    const missing = exception.behaviorChecks.find((check) => {
      const result = git(cwd, ["cat-file", "-t", `HEAD:${check}`], [0, 1, 128]);
      return result.status !== 0 || result.stdout.trim() !== "blob";
    });
    if (missing === undefined) {
      return { status: "exception", via: "exception", detail: singleLine(exception.reason) };
    }
    missingCheck ??= missing;
  }
  const detail =
    missingCheck === undefined
      ? `adoption row "${feature}" was not updated and no exception names a behavior check`
      : `exception for adoption row "${feature}" names a missing behavior check at HEAD: ${missingCheck}`;
  return { status: "fail", via: "none", detail: singleLine(detail) };
}

export function evaluateGate(input: {
  cwd: string;
  upstream: string;
  base: string;
  register: string;
}): GateReport {
  const { cwd } = input;
  const register = NodePath.resolve(cwd, input.register);
  const rows = readRegister(register);
  const exceptions = readExceptions(register);
  const head = resolveCommit(cwd, "HEAD");
  const base = resolveCommit(cwd, input.base);
  const upstream = resolveCommit(cwd, input.upstream);
  const upstreamPin = git(cwd, ["merge-base", head, upstream]).stdout.trim();
  const forkPaths = forkChangedPaths({ cwd, upstream });
  const items = [
    pathCheck(
      "coverage",
      unregisteredPaths(rows, forkPaths),
      "all fork-changed paths match a register row",
      "fork-changed path(s) match no register row",
    ),
    pathCheck(
      "row-agreement",
      undecidedPaths(rows, forkPaths).map(({ path }) => path),
      "all matching register rows agree or keep ours",
      "fork-changed path(s) sit in rows that disagree, none keeping ours",
    ),
  ];

  const top = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
  const baseRows = readBaseRegister(top, base, register);
  const { changed, renameOnly } = diffPaths({ cwd, from: base, to: "HEAD" });
  for (const path of [...changed, ...renameOnly].sort()) {
    const owner = owningRow(rows, path);
    if (!owner || owner.decision === "keep ours") continue;
    const item = { id: `adoption:${path}`, row: owner.feature };
    if (
      !baseRows.some(
        (row) => row.feature === owner.feature && NodeUtil.isDeepStrictEqual(row, owner),
      )
    ) {
      items.push({
        ...item,
        status: "pass",
        via: "row-updated",
        detail: "owning adoption row was updated",
      });
    } else if (renameOnly.has(path)) {
      items.push({
        ...item,
        status: "exception",
        via: "identity-only",
        detail: "identity-only RuCode rename",
      });
    } else {
      items.push({ ...item, ...exceptionResult(top, owner.feature, path, exceptions) });
    }
  }
  return {
    head,
    base,
    upstreamPin,
    status: items.some((item) => item.status === "fail") ? "fail" : "pass",
    items,
  };
}

const USAGE = `Usage:
  node .agents/skills/upstream-sync/scripts/adoptionGate.ts --upstream <ref> --base <ref> [--register <path>] [--json]
  node .agents/skills/upstream-sync/scripts/adoptionGate.ts --help

--register defaults to ${DEFAULT_REGISTER} under the repository top.
Exit codes: 0 passed, 1 git failed, 2 invalid input, 3 checklist failed.`;

function main(args: readonly string[]): number {
  try {
    const { values } = NodeUtil.parseArgs({
      args: [...args],
      options: {
        upstream: { type: "string" },
        base: { type: "string" },
        register: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    if (!values.upstream) throw new RegisterInputError("this command needs --upstream <ref>");
    if (!values.base) throw new RegisterInputError("this command needs --base <ref>");
    if (values.register === "") throw new RegisterInputError("--register needs a path");

    const cwd = process.cwd();
    const register =
      values.register ??
      NodePath.join(git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim(), DEFAULT_REGISTER);
    const report = evaluateGate({ cwd, upstream: values.upstream, base: values.base, register });
    if (values.json) {
      console.log(JSON.stringify(report));
    } else {
      for (const item of report.items) {
        if (item.status !== "pass")
          console.log(`${item.status} ${singleLine(item.id)}: ${item.detail}`);
      }
      console.log(`${report.status}: ${report.items.length} checklist item(s)`);
    }
    return report.status === "pass" ? 0 : 3;
  } catch (error) {
    if (error instanceof GitCommandError) {
      console.error(error.message);
      return 1;
    }
    if (
      error instanceof RegisterInputError ||
      (error instanceof TypeError &&
        "code" in error &&
        String(error.code).startsWith("ERR_PARSE_ARGS"))
    ) {
      console.error(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
