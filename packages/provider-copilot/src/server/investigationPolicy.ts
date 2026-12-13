import type { PermissionRequest, PermissionRequestResult } from "@microsoft/copilot-sdk";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The SDK calls its hooks outside any Effect runtime.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pure path resolution runs inside synchronous SDK hooks.
import * as NodePath from "node:path";

import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";

export const INVESTIGATION_TOOLS = ["view", "grep", "glob", "bash"];

const READ_ONLY_GIT_COMMAND = /^git\s+(?:diff|log|show)(?:\s+[\w./:@^~=+,%-]+)*$/;
// An allow list: git has too many options that write or read files, and new ones keep arriving.
const SAFE_GIT_OPTION =
  /^(?:--|-p|-s|-n\d*|-\d+|-U\d+|-w|--patch|--no-patch|--stat|--numstat|--shortstat|--summary|--name-only|--name-status|--oneline|--(?:format|pretty)=[\w%:.,+-]*|--max-count=\d+|--unified=\d+|--diff-filter=[A-Za-z]+|--reverse|--no-merges|--first-parent|--follow|--cached|--staged|--no-color|--no-renames)$/;
const INVESTIGATION_FEEDBACK =
  "Read-only: only plain git diff, git log, and git show run, with common options and no pipes, and only files in this checkout can be read.";

// `git diff` compares files anywhere once a path leaves the checkout, even without `--no-index`.
const hasParentTraversal = (segment: string) => segment.split(/[\\/]/).includes("..");
const hasUnsafePath = (segment: string) =>
  /^(?:[/~\\]|[A-Za-z]:)/.test(segment) || hasParentTraversal(segment);
// After a rev colon (`HEAD:~x`), `~` is a literal tree path rather than shell home expansion.
const hasUnsafeRevPath = (segment: string) =>
  /^(?:[/\\]|[A-Za-z]:)/.test(segment) || hasParentTraversal(segment);

const staysInCheckout = (word: string) => {
  if (hasUnsafePath(word)) return false;
  // Leading `:/` is git's commit-message search or repo-root pathspec, not an OS root path.
  const start = word.startsWith(":/") ? 1 : 0;
  for (let index = word.indexOf(":", start); index !== -1; index = word.indexOf(":", index + 1)) {
    if (hasUnsafeRevPath(word.slice(index + 1))) return false;
  }
  return true;
};

const isReadOnlyGitCommand = (command: string) => {
  const trimmed = command.trim();
  if (/[\r\n\t]/.test(trimmed) || !READ_ONLY_GIT_COMMAND.test(trimmed)) return false;
  return trimmed
    .split(/\s+/)
    .slice(2)
    .every((word) => (word.startsWith("-") ? SAFE_GIT_OPTION.test(word) : staysInCheckout(word)));
};

// Any other text argument counts as a path, so an argument we have not seen fails closed.
const NON_PATH_TOOL_ARGS = new Set(["pattern", "glob", "output_mode", "type", "description"]);

const isCheckoutPattern = (pattern: string) =>
  !pattern.includes("..") && !/(?:^|[{,])\s*(?:[/~\\]|[A-Za-z]:)/.test(pattern);

const collectStrings = (value: unknown): ReadonlyArray<string> => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  const record = unknownRecord(value);
  return record === undefined ? [] : Object.values(record).flatMap(collectStrings);
};

export function isInsideDirectory(directory: string, candidate: string): boolean {
  if (candidate.split(/[\\/]/).includes("..")) return false;
  const root = NodePath.resolve(directory);
  const target = NodePath.resolve(root, candidate);
  const relative = NodePath.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

/** A change request can add a symlink out of the checkout, so its real path has to be inside. */
async function resolvesInsideDirectory(
  directory: string,
  candidate: string,
  resolvePath: (path: string) => Promise<string>,
) {
  if (!isInsideDirectory(directory, candidate)) return false;
  try {
    const resolvedTargetInput = NodePath.resolve(directory, candidate);
    const [root, target] = await Promise.all([
      resolvePath(directory),
      resolvePath(resolvedTargetInput),
    ]);
    return isInsideDirectory(root, target);
  } catch {
    return false;
  }
}

/**
 * The enforcement point: Copilot runs commands it considers read-only, `git diff --output`
 * included, without a permission request, but this hook sees every tool call.
 */
export async function copilotInvestigationToolDecision(
  input: { readonly toolName: string; readonly toolArgs: unknown },
  cwd: string,
  resolvePath: (path: string) => Promise<string> = NodeFSP.realpath,
) {
  const args = unknownRecord(input.toolArgs);
  if (args === undefined) {
    return {
      permissionDecision: "deny",
      permissionDecisionReason: INVESTIGATION_FEEDBACK,
    } as const;
  }
  const globValue = args[input.toolName === "glob" ? "pattern" : "glob"];
  const glob = typeof globValue === "string" ? globValue : undefined;
  const paths = Object.entries(args).flatMap(([name, value]) =>
    NON_PATH_TOOL_ARGS.has(name) ? [] : collectStrings(value),
  );
  const command = typeof args.command === "string" ? args.command : "";
  const allowed =
    input.toolName === "bash"
      ? isReadOnlyGitCommand(command)
      : INVESTIGATION_TOOLS.includes(input.toolName) &&
        (glob === undefined || isCheckoutPattern(glob)) &&
        (
          await Promise.all(paths.map((path) => resolvesInsideDirectory(cwd, path, resolvePath)))
        ).every(Boolean);
  return allowed
    ? ({ permissionDecision: "allow" } as const)
    : ({ permissionDecision: "deny", permissionDecisionReason: INVESTIGATION_FEEDBACK } as const);
}

/** Second line behind the hook, for anything that still asks. */
export function copilotInvestigationDecision(
  request: PermissionRequest,
  cwd: string,
): PermissionRequestResult {
  const allowed =
    request.kind === "read"
      ? isInsideDirectory(cwd, request.resolvedPath ?? request.path)
      : request.kind === "shell" &&
        !request.hasWriteFileRedirection &&
        isReadOnlyGitCommand(request.fullCommandText);
  return allowed ? { kind: "approve-once" } : { kind: "reject", feedback: INVESTIGATION_FEEDBACK };
}
