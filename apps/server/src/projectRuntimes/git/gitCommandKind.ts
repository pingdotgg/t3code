// @effect-diagnostics nodeBuiltinImport:off - A pure argv parser has no FileSystem or Path service to use.
import * as NodePath from "node:path";

export type GitCommandKind = "read-only" | "mutating";

export interface GitInvocation {
  readonly subcommand: string | undefined;
  /** The arguments after the subcommand. */
  readonly rest: ReadonlyArray<string>;
  /** Where git runs once every `-C` is applied in order. */
  readonly effectiveDirectory: string;
  /** The arguments without the leading `-C` options, for a git started in `effectiveDirectory`. */
  readonly argsInEffectiveDirectory: ReadonlyArray<string>;
}

const OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(["-c", "-C"]);
const OPTIONS_WITH_ATTACHED_OR_SEPARATE_VALUE: ReadonlyArray<string> = [
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
];
const OPTIONS_WITHOUT_VALUE: ReadonlySet<string> = new Set([
  "--no-pager",
  "-P",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--no-replace-objects",
  "--bare",
]);

export function parseGitInvocation(
  args: ReadonlyArray<string>,
  cwd: string | undefined,
): GitInvocation {
  let directory = cwd ?? process.cwd();
  const directoryOptionIndexes = new Set<number>();
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (OPTIONS_WITH_VALUE.has(arg)) {
      if (arg === "-C" && args[index + 1] !== undefined) {
        directory = NodePath.resolve(directory, args[index + 1]!);
        directoryOptionIndexes.add(index).add(index + 1);
      }
      index += 2;
    } else if (
      OPTIONS_WITH_ATTACHED_OR_SEPARATE_VALUE.some((option) => arg.startsWith(`${option}=`))
    ) {
      index += 1;
    } else if (OPTIONS_WITH_ATTACHED_OR_SEPARATE_VALUE.includes(arg)) {
      index += 2;
    } else if (OPTIONS_WITHOUT_VALUE.has(arg)) {
      index += 1;
    } else {
      break;
    }
  }
  const subcommand = args[index];
  return {
    subcommand: subcommand === undefined || subcommand.startsWith("-") ? undefined : subcommand,
    rest: args.slice(index + 1),
    effectiveDirectory: directory,
    argsInEffectiveDirectory: args.filter((_, position) => !directoryOptionIndexes.has(position)),
  };
}

const READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "diff-index",
  "diff-files",
  "diff-tree",
  "log",
  "show",
  "rev-parse",
  "rev-list",
  "ls-files",
  "ls-tree",
  "cat-file",
  "for-each-ref",
  "show-ref",
  "merge-base",
  "name-rev",
  "describe",
  "blame",
  "grep",
  "check-ignore",
  "check-attr",
  "check-ref-format",
  "count-objects",
  "var",
  "version",
]);

const CONFIG_READ_FLAGS: ReadonlySet<string> = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
]);

const BRANCH_MUTATION_FLAGS: ReadonlySet<string> = new Set([
  "-d",
  "-D",
  "-m",
  "-M",
  "-c",
  "-C",
  "-f",
  "--delete",
  "--move",
  "--copy",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
  "--track",
  "--no-track",
]);

const BRANCH_FLAGS_WITH_VALUE: ReadonlySet<string> = new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
]);

const isShortFlagGroup = (arg: string) => /^-[A-Za-z]+$/.test(arg);

const flagName = (arg: string) => (arg.startsWith("--") ? arg.split("=")[0]! : arg);

const positionals = (rest: ReadonlyArray<string>, flagsWithValue: ReadonlySet<string>) => {
  const found: Array<string> = [];
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (arg === "--") {
      found.push(...rest.slice(index + 1));
      break;
    }
    if (arg.startsWith("-") && arg !== "-") {
      if (flagsWithValue.has(arg)) index += 1;
      continue;
    }
    found.push(arg);
  }
  return found;
};

const optionsBeforeSeparator = (rest: ReadonlyArray<string>) => {
  const separator = rest.indexOf("--");
  return separator < 0 ? rest : rest.slice(0, separator);
};

const isReadOnlyBranch = (rest: ReadonlyArray<string>) => {
  const options = optionsBeforeSeparator(rest);
  const mutates = options.some(
    (arg) =>
      BRANCH_MUTATION_FLAGS.has(flagName(arg)) || (isShortFlagGroup(arg) && /[dDmMcCfu]/.test(arg)),
  );
  if (mutates) return false;
  const lists = options.some(
    (arg) =>
      arg === "--list" ||
      arg === "--show-current" ||
      (isShortFlagGroup(arg) && arg.slice(1).includes("l")),
  );
  return lists || positionals(rest, BRANCH_FLAGS_WITH_VALUE).length === 0;
};

const isReadOnlyConfig = (rest: ReadonlyArray<string>) =>
  rest.some((arg) => CONFIG_READ_FLAGS.has(flagName(arg))) ||
  positionals(rest, new Set())[0] === "get" ||
  positionals(rest, new Set())[0] === "list";

const isReadOnlySymbolicRef = (rest: ReadonlyArray<string>) =>
  positionals(rest, new Set()).length === 1 &&
  !optionsBeforeSeparator(rest).some((arg) => arg === "-d" || arg === "--delete" || arg === "-m");

const isReadOnlyRemote = (rest: ReadonlyArray<string>) => {
  const [first] = positionals(rest, new Set());
  return first === undefined || first === "get-url";
};

const isReadOnlyHashObject = (rest: ReadonlyArray<string>) =>
  !optionsBeforeSeparator(rest).some((arg) => /^-[A-Za-z]*w[A-Za-z]*$/.test(arg));

/** An allowlist: anything not named here, including checkpoint plumbing, counts as mutating. */
export function classifyGitInvocation(invocation: GitInvocation): GitCommandKind {
  const { subcommand, rest } = invocation;
  if (subcommand === undefined) return "mutating";
  if (READ_ONLY_SUBCOMMANDS.has(subcommand)) return "read-only";
  const readOnly = (() => {
    switch (subcommand) {
      case "config":
        return isReadOnlyConfig(rest);
      case "worktree":
        return rest[0] === "list";
      case "branch":
        return isReadOnlyBranch(rest);
      case "symbolic-ref":
        return isReadOnlySymbolicRef(rest);
      case "remote":
        return isReadOnlyRemote(rest);
      case "hash-object":
        return isReadOnlyHashObject(rest);
      default:
        return false;
    }
  })();
  return readOnly ? "read-only" : "mutating";
}

const HOOK_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "commit",
  "push",
  "pull",
  "merge",
  "rebase",
  "am",
  "checkout",
  "switch",
  "cherry-pick",
  "revert",
  "clone",
]);

export function gitInvocationRunsHooks(
  invocation: GitInvocation,
  args: ReadonlyArray<string>,
): boolean {
  if (args.includes("core.hooksPath=/dev/null")) return false;
  const { subcommand, rest } = invocation;
  if (subcommand === undefined) return false;
  return (
    HOOK_SUBCOMMANDS.has(subcommand) ||
    (subcommand === "worktree" && rest[0] === "add") ||
    (subcommand === "hook" && rest[0] === "run")
  );
}
