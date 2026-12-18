import { reportSteps, type ProgressReporter } from "./WorkflowProgress.ts";
import type { GitWorkflowStep } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  GitManagerError,
  type GitStackStatusResult,
  type GitStackManageInput,
} from "@t3tools/contracts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { gitCommandFailureDetail } from "../vcs/GitVcsDriverCore.ts";

const LayerState = Schema.Struct({
  branch: Schema.String,
  parentHead: Schema.String,
  remoteHead: Schema.NullOr(Schema.String),
});
const StackState = Schema.Struct({
  base: Schema.String,
  baseRef: Schema.String,
  remote: Schema.String,
  layers: Schema.Array(LayerState),
});
const SavedState = Schema.Array(StackState);
const Journal = Schema.Struct({
  stack: StackState,
  originalBranch: Schema.String,
  cwd: Schema.String,
  index: Schema.Number,
  phase: Schema.Literals(["rebase", "push", "hooks"]),
  publishBranches: Schema.optional(Schema.Array(Schema.String)),
  rebasedBranches: Schema.optional(Schema.Array(Schema.String)),
  pushedBranches: Schema.optional(Schema.Array(Schema.String)),
  hookIndex: Schema.optional(Schema.Number),
  hookCwd: Schema.optional(Schema.String),
  deletedBranches: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  originalHeads: Schema.Record(Schema.String, Schema.String),
  installedHeads: Schema.Record(Schema.String, Schema.String),
  expectedRemoteHeads: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  targetBase: Schema.String,
});
const isManagerError = Schema.is(GitManagerError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
type Stack = typeof StackState.Type;
type Operation = typeof Journal.Type;
type NameLayer = (base: string, tip: string) => Effect.Effect<string, GitManagerError>;
type AfterPush = (cwd: string, branch: string) => Effect.Effect<void, GitManagerError>;
interface UpdateOptions {
  readonly stack?: Stack;
  readonly publishThrough?: string;
  readonly forceWithLease?: boolean | undefined;
  readonly includeLatestBase?: boolean | undefined;
  readonly mergedBranches?: readonly string[];
  readonly report?: (branch: string) => Effect.Effect<void>;
  readonly afterPush?: AfterPush;
  readonly onProgress?: ProgressReporter;
}
const GlabRef = Schema.Struct({
  prev: Schema.String,
  next: Schema.String,
  sha: Schema.String,
  branch: Schema.String,
});

const extendsStack = (stack: Stack, base: string, branches: readonly string[]) =>
  stack.base === base &&
  stack.layers.every(
    (layer, index) =>
      branches.includes(layer.branch) &&
      (index === 0 ||
        branches.indexOf(stack.layers[index - 1]!.branch) < branches.indexOf(layer.branch)),
  );

const isLowerStack = (stack: Stack, branches: readonly string[], branch: string) =>
  extendsStack(stack, stack.base, branches) &&
  stack.layers.every((layer) => branches.indexOf(layer.branch) < branches.indexOf(branch));

function stackProgress(
  journal: Pick<
    Operation,
    | "stack"
    | "index"
    | "phase"
    | "pushedBranches"
    | "hookIndex"
    | "publishBranches"
    | "rebasedBranches"
  >,
): GitWorkflowStep[] {
  return journal.stack.layers.flatMap((layer, index) => {
    const rebase: GitWorkflowStep = {
      id: `${layer.branch}:rebase`,
      group: layer.branch,
      label: "Rebase",
      state:
        index < journal.index
          ? journal.rebasedBranches && !journal.rebasedBranches.includes(layer.branch)
            ? "skipped"
            : "completed"
          : "pending",
    };
    if (journal.publishBranches && !journal.publishBranches.includes(layer.branch)) return [rebase];
    return [
      rebase,
      {
        id: `${layer.branch}:push`,
        group: layer.branch,
        label: "Push",
        state:
          journal.phase === "hooks"
            ? journal.pushedBranches?.includes(layer.branch)
              ? "completed"
              : "skipped"
            : "pending",
      },
      {
        id: `${layer.branch}:hooks`,
        group: layer.branch,
        label: "Post-push hooks",
        state:
          journal.phase === "hooks"
            ? !journal.pushedBranches?.includes(layer.branch)
              ? "skipped"
              : journal.pushedBranches.indexOf(layer.branch) < (journal.hookIndex ?? 0)
                ? "completed"
                : "pending"
            : "pending",
      },
    ];
  });
}

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const process = yield* VcsProcess.VcsProcess;
  const failure = (cwd: string, detail: string, cause?: unknown) =>
    new GitManagerError({
      operation: "stack",
      cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  const git = Effect.fn("BranchStack.git")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    allowNonZeroExit = false,
  ) {
    let diagnostic: string | undefined;
    return yield* process
      .run({
        operation: "BranchStack.git",
        command: "git",
        args,
        cwd,
        allowNonZeroExit,
        classifyFailure: (stderr) => {
          diagnostic = gitCommandFailureDetail(stderr, "Git returned no diagnostic.");
          return null;
        },
        env: { GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
        timeoutMs: 10 * 60_000,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "stack",
              cwd,
              detail: "The stack Git operation failed.",
              diagnostics: [
                gitCommandFailureDetail(`git ${args.join(" ")}`, "git"),
                diagnostic ??
                  gitCommandFailureDetail(cause.message, "Git could not complete the operation."),
              ]
                .join("\n")
                .slice(0, 2000),
              cause,
            }),
        ),
      );
  });
  const text = Effect.fn("BranchStack.text")(function* (cwd: string, args: ReadonlyArray<string>) {
    return (yield* git(cwd, args)).stdout.trim();
  });
  const config = Effect.fn("BranchStack.config")(function* (cwd: string, key: string) {
    const result = yield* git(cwd, ["config", "--get", key], true);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  });
  const common = Effect.fn("BranchStack.common")(function* (cwd: string) {
    return yield* text(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  });
  const read = Effect.fn("BranchStack.read")(function* <S extends Schema.Top>(
    cwd: string,
    filename: string,
    schema: S,
  ) {
    if (!(yield* fs.exists(filename))) return null;
    return yield* fs.readFileString(filename).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
      Effect.mapError((cause) =>
        failure(cwd, "Stack metadata could not be read. It has been left unchanged.", cause),
      ),
    );
  });
  const write = Effect.fn("BranchStack.write")(function* (
    cwd: string,
    filename: string,
    value: unknown,
  ) {
    const encoded = yield* encodeJson(value).pipe(
      Effect.mapError((cause) => failure(cwd, "Stack metadata could not be encoded.", cause)),
    );
    yield* fs.writeFileString(`${filename}.tmp`, encoded).pipe(
      Effect.andThen(fs.rename(`${filename}.tmp`, filename)),
      Effect.mapError((cause) => failure(cwd, "Stack metadata could not be saved.", cause)),
    );
  });
  const paths = Effect.fn("BranchStack.paths")(function* (cwd: string) {
    const dir = yield* common(cwd);
    const worktreeDir = yield* text(cwd, ["rev-parse", "--absolute-git-dir"]);
    const operations = path.join(dir, "t3-stack-operations");
    const key = worktreeDir === dir ? "root" : `worktree-${path.basename(worktreeDir)}`;
    return {
      state: path.join(dir, "t3-branch-stacks.json"),
      journal: path.join(operations, `${key}.json`),
      legacyJournal: path.join(dir, "t3-stack-operation.json"),
      operations,
      dir,
    };
  });
  const readOperations = Effect.fn("BranchStack.readOperations")(function* (cwd: string) {
    const files = yield* paths(cwd);
    const names = (yield* fs.exists(files.operations))
      ? yield* fs.readDirectory(files.operations)
      : [];
    const records = yield* Effect.forEach(
      [
        files.legacyJournal,
        ...names
          .filter((name) => name.endsWith(".json"))
          .map((name) => path.join(files.operations, name)),
      ],
      (filename) => read(cwd, filename, Journal),
      { concurrency: 4 },
    );
    return records.filter((record) => record !== null);
  });
  const readOperation = Effect.fn("BranchStack.readOperation")(function* (cwd: string) {
    const files = yield* paths(cwd);
    const own = yield* read(cwd, files.journal, Journal);
    if (own) return own;
    const legacy = yield* read(cwd, files.legacyJournal, Journal);
    const root = yield* text(cwd, ["rev-parse", "--show-toplevel"]);
    return legacy?.cwd === root ? legacy : null;
  });
  const writeOperation = Effect.fn("BranchStack.writeOperation")(function* (
    cwd: string,
    operation: Operation,
  ) {
    const files = yield* paths(cwd);
    yield* withWorkspaceLease(
      files.state,
      Effect.gen(function* () {
        yield* fs.makeDirectory(files.operations, { recursive: true });
        yield* write(cwd, files.journal, operation);
        const legacy = yield* read(cwd, files.legacyJournal, Journal);
        if (legacy?.cwd === operation.cwd) yield* fs.remove(files.legacyJournal);
      }),
    );
  });
  const removeOperation = Effect.fn("BranchStack.removeOperation")(function* (cwd: string) {
    const files = yield* paths(cwd);
    const root = yield* text(cwd, ["rev-parse", "--show-toplevel"]);
    yield* withWorkspaceLease(
      files.state,
      Effect.gen(function* () {
        if (yield* fs.exists(files.journal)) yield* fs.remove(files.journal);
        const legacy = yield* read(cwd, files.legacyJournal, Journal);
        if (legacy?.cwd === root) yield* fs.remove(files.legacyJournal);
      }),
    );
  });
  const assertUnclaimed = Effect.fn("BranchStack.assertUnclaimed")(function* (
    cwd: string,
    branches: readonly string[],
    base?: string,
  ) {
    const root = yield* text(cwd, ["rev-parse", "--show-toplevel"]);
    for (const operation of yield* readOperations(cwd)) {
      if (operation.cwd === root) continue;
      const reserved = new Set([
        ...Object.keys(operation.originalHeads),
        ...operation.stack.layers.map((layer) => layer.branch),
      ]);
      if (
        branches.some((branch) => reserved.has(branch) || branch === operation.stack.base) ||
        (base && reserved.has(base))
      )
        return yield* failure(
          cwd,
          `These branches are reserved by a stack operation in ${operation.cwd}. Continue or abort it there first.`,
        );
    }
  });
  const head = (cwd: string, branch: string) =>
    text(cwd, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
  const restoreCheckout = Effect.fn("BranchStack.restoreCheckout")(function* (
    cwd: string,
    branch: string,
  ) {
    if ((yield* text(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])) === branch) return;
    const ref = yield* git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], true);
    // A merged return branch can disappear while its descendants are being restacked.
    if (ref.exitCode === 1) return;
    if (ref.exitCode !== 0)
      return yield* failure(
        cwd,
        "Could not verify the original branch before restoring the checkout.",
      );
    yield* git(cwd, ["checkout", "--quiet", "--no-guess", branch, "--"]);
  });
  const isAncestor = Effect.fn("BranchStack.isAncestor")(function* (
    cwd: string,
    a: string,
    b: string,
  ) {
    return (yield* git(cwd, ["merge-base", "--is-ancestor", a, b], true)).exitCode === 0;
  });
  const rewrittenParentHead = Effect.fn("BranchStack.rewrittenParentHead")(
    function* (cwd: string, branch: string, previous: string, current: string, shared: string) {
      const files = yield* paths(cwd);
      const saved = ((yield* read(cwd, files.state, SavedState)) ?? []).find((stack) =>
        stack.layers.some((layer) => layer.branch === branch),
      );
      if (!saved) return;
      const log = yield* git(
        cwd,
        ["reflog", "show", "--format=%H%x09%gs", "--max-count=100", `refs/heads/${branch}`],
        true,
      );
      if (log.exitCode !== 0) return;
      for (const line of log.stdout.trim().split("\n")) {
        const match = /^([0-9a-f]{40,64})\trebase \(finish\): .* onto ([0-9a-f]{40,64})$/.exec(
          line,
        );
        if (!match || !(yield* isAncestor(cwd, match[1]!, current))) continue;
        const onto = match[2]!;
        if (
          !(yield* isAncestor(cwd, shared, onto)) ||
          !(yield* isAncestor(cwd, onto, saved.baseRef))
        )
          return;
        const oldRange = `${shared}..${previous}`;
        const commits = (yield* text(cwd, ["rev-list", "--reverse", "--first-parent", oldRange]))
          .split("\n")
          .filter(Boolean);
        const rewritten = (yield* text(cwd, [
          "rev-list",
          "--reverse",
          "--first-parent",
          `${onto}..${match[1]}`,
        ]))
          .split("\n")
          .filter(Boolean);
        const boundary = rewritten[commits.length - 1];
        if (!boundary || !(yield* isAncestor(cwd, onto, boundary))) return;
        const newRange = `${onto}..${boundary}`;
        if (
          (yield* text(cwd, ["rev-list", "--count", "--min-parents=2", oldRange, newRange])) !== "0"
        )
          return;
        // Only a complete, unchanged prefix can be excluded from this layer's replay.
        const comparison = (yield* text(cwd, [
          "range-diff",
          "--no-color",
          "--no-dual-color",
          "--no-patch",
          "--no-ext-diff",
          "--abbrev=64",
          oldRange,
          newRange,
        ])).split("\n");
        if (comparison.length !== commits.length) return;
        if (
          comparison.every((row, index) => {
            const entry =
              /^\s*(\d+):\s+([0-9a-f]{40,64})\s+=\s+(\d+):\s+([0-9a-f]{40,64})(?:\s|$)/.exec(row);
            return (
              entry !== null &&
              Number(entry[1]) === index + 1 &&
              Number(entry[3]) === index + 1 &&
              entry[2] === commits[index] &&
              entry[4] === rewritten[index]
            );
          })
        )
          return boundary;
        return;
      }
    },
    (effect, cwd: string) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isManagerError(cause)
            ? cause
            : failure(cwd, "Stack metadata could not be accessed.", cause),
        ),
      ),
  );
  const refreshParentHead = Effect.fn("BranchStack.refreshParentHead")(function* (
    cwd: string,
    branch: string,
    previous: string,
    parent: string,
    current: string,
  ) {
    if (
      (yield* isAncestor(cwd, parent, current)) &&
      (previous === parent || !(yield* isAncestor(cwd, parent, previous)))
    )
      return parent;
    const shared = yield* text(cwd, ["merge-base", parent, current]);
    if (yield* isAncestor(cwd, previous, shared)) return shared;
    // A rewritten parent may share only the stack base; its old tip still delimits this layer.
    if (yield* isAncestor(cwd, previous, current)) return previous;
    if (shared === parent) return parent;
    const rewritten = yield* rewrittenParentHead(cwd, branch, previous, current, shared);
    if (rewritten) return rewritten;
    return yield* failure(
      cwd,
      `The saved parent boundary for ${branch} no longer matches its history. Check its parent in Edit layers before retrying.`,
    );
  });
  const worktrees = Effect.fn("BranchStack.worktrees")(function* (cwd: string) {
    const output = yield* text(cwd, ["worktree", "list", "--porcelain", "-z"]);
    const result = new Map<string, string>();
    let owner = "";
    for (const field of output.split("\0")) {
      if (field.startsWith("worktree ")) owner = field.slice(9);
      if (field.startsWith("branch refs/heads/")) result.set(field.slice(18), owner);
    }
    return result;
  });
  const defaults = Effect.fn("BranchStack.defaults")(function* (cwd: string, branch: string) {
    const remote =
      (yield* config(cwd, `branch.${branch}.pushRemote`)) ??
      (yield* config(cwd, "remote.pushDefault")) ??
      (yield* config(cwd, `branch.${branch}.remote`)) ??
      "origin";
    const baseRemote = (yield* config(cwd, "t3.stackBaseRemote")) ?? "origin";
    const symbolic = yield* git(
      cwd,
      ["symbolic-ref", "--quiet", `refs/remotes/${baseRemote}/HEAD`],
      true,
    );
    const base =
      symbolic.exitCode === 0
        ? symbolic.stdout.trim().replace(`refs/remotes/${baseRemote}/`, "")
        : (yield* git(cwd, ["show-ref", "--verify", "--quiet", "refs/heads/main"], true))
              .exitCode === 0
          ? "main"
          : "master";
    return { remote, base, baseRemote };
  });
  const discover = Effect.fn("BranchStack.discover")(function* (
    cwd: string,
    branch: string,
    dir: string,
    base: string,
    baseRemote: string,
  ) {
    const stacked = path.join(dir, "stacked");
    if (yield* fs.exists(stacked)) {
      const names = yield* fs
        .readDirectory(stacked)
        .pipe(
          Effect.mapError((cause) => failure(cwd, "Could not inspect glab stack metadata.", cause)),
        );
      for (const name of names.slice(0, 100)) {
        const root = path.join(stacked, name);
        if ((yield* fs.stat(root)).type !== "Directory") continue;
        const files = yield* fs.readDirectory(root);
        const refs = [];
        for (const file of files.filter((name) => name.endsWith(".json")).slice(0, 50)) {
          const ref = yield* read(cwd, path.join(root, file), GlabRef);
          if (ref) refs.push(ref);
        }
        if (!refs.some((ref) => ref.branch === branch)) continue;
        const ordered: string[] = [];
        let next = refs.find((ref) => ref.prev === "");
        while (next && !ordered.includes(next.branch)) {
          ordered.push(next.branch);
          const id = next.next;
          next = refs.find((ref) => ref.sha === id);
        }
        if (ordered.length !== refs.length)
          return yield* failure(cwd, "The glab stack has inconsistent layer ordering.");
        const savedBase = path.join(root, "BASE_BRANCH");
        return {
          base: (yield* fs.exists(savedBase)) ? (yield* fs.readFileString(savedBase)).trim() : base,
          branches: ordered,
        };
      }
    }
    if (!branch || branch === base) return { base, branches: [] };
    const refs = (yield* text(cwd, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/heads",
    ]))
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, sha] = line.split(" ");
        return [name!.slice("refs/heads/".length), sha!] as const;
      });
    const branches = refs.map(([name]) => name!).filter((name) => name !== base);
    const namesByHead = new Map<string, string[]>();
    for (const [name, sha] of refs) {
      if (name === base || !sha) continue;
      namesByHead.set(sha, [...(namesByHead.get(sha) ?? []), name!]);
    }
    const parents = new Map<string, string>();
    const configured = yield* git(
      cwd,
      ["config", "--get-regexp", "^branch\\..*\\.(t3-merge-base|gh-merge-base)$"],
      true,
    );
    for (const line of configured.stdout.trim().split("\n")) {
      const match = /^branch\.(.*)\.(t3-merge-base|gh-merge-base)\s+(.*)$/.exec(line);
      if (match && (match[2] === "t3-merge-base" || !parents.has(match[1]!)))
        parents.set(match[1]!, match[3]!.replace(/^refs\/heads\//, ""));
    }
    const remoteBase = `refs/remotes/${baseRemote}/${base}`;
    const remoteBaseExists =
      (yield* git(cwd, ["rev-parse", "--verify", remoteBase], true)).exitCode === 0;
    const history = yield* git(
      cwd,
      [
        "rev-list",
        "--first-parent",
        "--parents",
        "--branches",
        "--not",
        remoteBaseExists ? remoteBase : base,
      ],
      true,
    );
    if (history.exitCode === 0) {
      const previous = new Map(
        history.stdout
          .trim()
          .split("\n")
          .map((line) => {
            const [sha, parent] = line.split(" ");
            return [sha!, parent] as const;
          }),
      );
      for (const [name, sha] of refs) {
        if (name === base) continue;
        let ancestor = previous.get(sha!);
        while (ancestor) {
          if (!previous.has(ancestor)) break;
          const candidates = namesByHead.get(ancestor);
          if (candidates) {
            if (candidates.length === 1) {
              const candidate = candidates[0]!;
              const recorded = parents.get(name!);
              if (
                !recorded ||
                !branches.includes(recorded) ||
                recorded === candidate ||
                (yield* isAncestor(cwd, `refs/heads/${recorded}`, `refs/heads/${candidate}`))
              ) {
                parents.set(name!, candidate);
              }
            }
            break;
          }
          ancestor = previous.get(ancestor);
        }
      }
    }
    const ordered = [branch];
    while (parents.has(ordered[0]!)) {
      const parent = parents.get(ordered[0]!)!;
      if (parent === base || !branches.includes(parent) || ordered.includes(parent)) break;
      ordered.unshift(parent);
    }
    while (true) {
      const children = branches.filter((name) => parents.get(name) === ordered.at(-1));
      if (children.length !== 1 || ordered.includes(children[0]!)) break;
      ordered.push(children[0]!);
    }
    return { base, branches: ordered };
  });
  const canAutoTrack = Effect.fn("BranchStack.canAutoTrack")(function* (
    cwd: string,
    branches: readonly string[],
  ) {
    const result = yield* git(
      cwd,
      ["config", "--get-regexp", "^branch\\..*\\.t3-stack-disabled$"],
      true,
    );
    const disabled = new Set(result.stdout.trim().split("\n"));
    return !branches.some((branch) => disabled.has(`branch.${branch}.t3-stack-disabled true`));
  });
  const inspect = Effect.fn("BranchStack.inspect")(
    function* (cwd: string, includeCandidates = true) {
      const files = yield* paths(cwd);
      const branchResult = yield* git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], true);
      const branch = branchResult.stdout.trim();
      const saved = (yield* read(cwd, files.state, SavedState)) ?? [];
      const ownJournal = yield* readOperation(cwd);
      const journal =
        ownJournal ??
        (yield* readOperations(cwd)).find(
          (operation) =>
            operation.stack.layers.some((layer) => layer.branch === branch) ||
            Object.hasOwn(operation.originalHeads, branch),
        );
      const active =
        journal?.stack ??
        saved.find((stack) => stack.layers.some((layer) => layer.branch === branch));
      if (!active && !includeCandidates)
        return {
          managed: false,
          needsAdoption: false,
          baseIsDefault: false,
          base: "",
          remote: "",
          layers: [] as GitStackStatusResult["layers"],
          operation: null,
        };
      const settings = yield* defaults(cwd, branch);
      const candidate =
        includeCandidates && !journal
          ? yield* discover(
              cwd,
              branch,
              files.dir,
              active?.base ?? settings.base,
              active?.baseRef.startsWith("refs/remotes/")
                ? active.baseRef.slice(13, -(active.base.length + 1))
                : settings.baseRemote,
            )
          : null;
      const base = active?.base ?? candidate?.base ?? settings.base;
      const canExtend =
        active &&
        candidate &&
        candidate.branches.length > active.layers.length &&
        extendsStack(active, candidate.base, candidate.branches) &&
        !saved.some(
          (stack) =>
            stack !== active &&
            stack.layers.some((layer) => candidate.branches.includes(layer.branch)) &&
            !isLowerStack(stack, candidate.branches, branch),
        ) &&
        (yield* canAutoTrack(
          cwd,
          candidate.branches.filter(
            (branch) => !active.layers.some((layer) => layer.branch === branch),
          ),
        ));
      const branches = canExtend
        ? candidate.branches
        : (active?.layers.map((layer) => layer.branch) ??
          candidate?.branches.filter(Boolean) ??
          []);
      const needsAdoption = !active || branches.length !== active.layers.length;
      const remote = active?.remote ?? settings.remote;
      const remoteRefs = new Map(
        (branches.length === 0
          ? ""
          : yield* text(cwd, [
              "for-each-ref",
              "--format=%(refname) %(objectname)",
              ...branches.map((name) => `refs/remotes/${remote}/${name}`),
            ])
        )
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [ref, sha] = line.split(" ");
            return [ref!, sha!] as const;
          }),
      );
      const owners = yield* worktrees(cwd);
      const layers: GitStackStatusResult["layers"][number][] = [];
      for (const [index, name] of branches.entries()) {
        const parent = branches[index - 1] ?? base;
        const parentRef =
          index === 0
            ? active?.baseRef.startsWith("refs/remotes/")
              ? active.baseRef
              : `refs/remotes/${settings.baseRemote}/${base}`
            : `refs/heads/${parent}`;
        let target = yield* git(cwd, ["rev-parse", "--verify", `${parentRef}^{commit}`], true);
        if (index === 0 && target.exitCode !== 0 && !active?.baseRef.startsWith("refs/remotes/")) {
          target = yield* git(
            cwd,
            ["rev-parse", "--verify", `${active?.baseRef ?? `refs/heads/${base}`}^{commit}`],
            true,
          );
        }
        const localHead = yield* git(
          cwd,
          ["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`],
          true,
        );
        const headSha = localHead.exitCode === 0 ? localHead.stdout.trim() : null;
        const remoteSha = remoteRefs.get(`refs/remotes/${remote}/${name}`);
        let upstream: { aheadCount: number; behindCount: number } | undefined;
        if (headSha !== null && remoteSha) {
          const counts =
            headSha === remoteSha
              ? [0, 0]
              : (yield* text(cwd, [
                  "rev-list",
                  "--left-right",
                  "--count",
                  `${headSha}...${remoteSha}`,
                ]))
                  .split(/\s+/)
                  .map(Number);
          upstream = { aheadCount: counts[0]!, behindCount: counts[1]! };
        }
        const parentSha = target.stdout.trim();
        const behindCount =
          headSha !== null && target.exitCode === 0
            ? Number(yield* text(cwd, ["rev-list", "--count", `${headSha}..${parentSha}`]))
            : 0;
        const recordedIndex = active?.layers.findIndex((layer) => layer.branch === name) ?? -1;
        const recorded = active?.layers[recordedIndex];
        const recordedParent = active?.layers[recordedIndex - 1]?.branch ?? active?.base;
        let previousParent =
          recorded && recordedParent === parent ? recorded.parentHead : undefined;
        if (active && headSha !== null && previousParent === undefined && target.exitCode === 0) {
          const shared = yield* git(cwd, ["merge-base", headSha, parentSha], true);
          if (shared.exitCode === 0) previousParent = shared.stdout.trim();
        }
        const parentWasRewound =
          headSha !== null &&
          behindCount === 0 &&
          target.exitCode === 0 &&
          previousParent !== undefined &&
          previousParent !== parentSha &&
          (yield* isAncestor(cwd, parentSha, previousParent)) &&
          (yield* isAncestor(cwd, previousParent, headSha));
        const needsRestack =
          behindCount > 0 ||
          parentWasRewound ||
          (headSha !== null && index > 0 && target.exitCode !== 0);
        layers.push({
          branch: name,
          parent,
          ...(previousParent ? { parentHead: previousParent } : {}),
          headSha,
          current: name === branch,
          needsRestack,
          behindCount,
          ...(upstream ? { upstream } : {}),
          worktreePath: owners.get(name) ?? null,
          hasChanges:
            !!active && owners.has(name)
              ? (yield* text(owners.get(name)!, ["status", "--porcelain"])) !== ""
              : false,
          pullRequest: null,
        });
      }
      const publishThrough = journal
        ? (journal.publishBranches ?? journal.stack.layers.map((layer) => layer.branch)).at(-1)
        : undefined;
      return {
        managed: active !== undefined,
        needsAdoption,
        baseIsDefault: base === settings.base,
        base,
        remote: active?.remote ?? settings.remote,
        layers,
        operation: journal
          ? {
              branch:
                journal.phase === "hooks"
                  ? (journal.pushedBranches?.[journal.hookIndex ?? 0] ?? journal.originalBranch)
                  : (journal.stack.layers[journal.index]?.branch ?? journal.originalBranch),
              cwd: journal.cwd,
              ...(publishThrough ? { publishThrough } : {}),
              phase: journal.phase,
              ...(journal.phase === "rebase"
                ? { hasConflicts: yield* hasRebaseConflicts(journal.cwd) }
                : {}),
            }
          : null,
      };
    },
    (effect, cwd: string, _includeCandidates?: boolean) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isManagerError(cause)
            ? cause
            : failure(cwd, "Stack metadata could not be accessed.", cause),
        ),
      ),
  );
  const saveStack = Effect.fn("BranchStack.saveStack")(function* (
    cwd: string,
    stack: Stack,
    oldBranches: readonly string[],
  ) {
    const files = yield* paths(cwd);
    yield* withWorkspaceLease(
      files.state,
      Effect.gen(function* () {
        yield* assertUnclaimed(
          cwd,
          [...oldBranches, ...stack.layers.map((layer) => layer.branch)],
          stack.base,
        );
        const saved = (yield* read(cwd, files.state, SavedState)) ?? [];
        yield* write(cwd, files.state, [
          ...saved.filter(
            (item) => !item.layers.some((layer) => oldBranches.includes(layer.branch)),
          ),
          ...(stack.layers.length > 0 ? [stack] : []),
        ]);
      }),
    );
  });
  const remoteHeads = Effect.fn("BranchStack.remoteHeads")(function* (
    cwd: string,
    remote: string,
    branches: readonly string[],
  ) {
    const output = yield* text(cwd, [
      "ls-remote",
      "--heads",
      remote,
      ...branches.map((branch) => `refs/heads/${branch}`),
    ]);
    const found = new Map(
      output
        .split("\n")
        .map((line) => line.split(/\s+/))
        .filter((entry) => entry.length === 2)
        .map(([sha, ref]) => [ref!, sha!]),
    );
    return Object.fromEntries(
      branches.map((branch) => [branch, found.get(`refs/heads/${branch}`) ?? null]),
    );
  });
  const assertClean = Effect.fn("BranchStack.assertClean")(function* (cwd: string) {
    if ((yield* text(cwd, ["status", "--porcelain"])) !== "")
      return yield* failure(cwd, "Commit or stash changes before updating the stack.");
  });
  const isRebasing = Effect.fn("BranchStack.isRebasing")(function* (cwd: string) {
    for (const marker of ["rebase-merge", "rebase-apply"]) {
      const filename = yield* text(cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        marker,
      ]);
      if (yield* fs.exists(filename)) return true;
    }
    return false;
  });
  const hasRebaseConflicts = Effect.fn("BranchStack.hasRebaseConflicts")(function* (cwd: string) {
    return (yield* text(cwd, ["ls-files", "--unmerged"])).length > 0;
  });
  const assertRebaseOwner = Effect.fn("BranchStack.assertRebaseOwner")(function* (
    cwd: string,
    branch: string,
    parent: string,
  ) {
    for (const marker of ["rebase-merge", "rebase-apply"]) {
      const dir = yield* text(cwd, ["rev-parse", "--path-format=absolute", "--git-path", marker]);
      if (!(yield* fs.exists(dir))) continue;
      const name = (yield* fs.readFileString(path.join(dir, "head-name"))).trim();
      const onto = (yield* fs.readFileString(path.join(dir, "onto"))).trim();
      if (name !== `refs/heads/${branch}` || onto !== parent)
        return yield* failure(
          cwd,
          "The active rebase does not match the saved stack operation. Recovery metadata has been kept.",
        );
    }
  });
  const runRebase = Effect.fn("BranchStack.runRebase")(function* (
    cwd: string,
    branch: string,
    parent: string,
    args: readonly string[],
  ) {
    if (args[1] === "--continue") yield* assertRebaseOwner(cwd, branch, parent);
    let next = args;
    for (let attempt = 0; ; attempt++) {
      const result = yield* git(cwd, next, true);
      if (result.exitCode === 0) return;
      const conflicts = yield* hasRebaseConflicts(cwd);
      const rebasing = yield* isRebasing(cwd);
      if (
        attempt < 2 &&
        !conflicts &&
        (yield* text(cwd, ["--no-optional-locks", "status", "--porcelain"])) === ""
      ) {
        if (rebasing) {
          yield* assertRebaseOwner(cwd, branch, parent);
          next = ["rebase", "--continue"];
          continue;
        }
        if (args[1] !== "--continue" && VcsProcess.isTransientGitExit(result.stderr)) {
          next = args;
          continue;
        }
      }
      return yield* new GitManagerError({
        operation: "stack",
        cwd,
        detail: conflicts
          ? `Stack update stopped at ${branch}. Resolve its conflicts, then Continue or Abort in the sidebar.`
          : `Rebase stopped at ${branch} without file conflicts. Continue retries the operation; Abort restores the local branches.`,
        diagnostics:
          (result.stderr || result.stdout)
            .split(/[\r\n]+/u)
            .map((line) => gitCommandFailureDetail(line, ""))
            .filter(Boolean)
            .join("\n")
            .slice(0, 2000) || `Git exited with code ${result.exitCode}.`,
      });
    }
  });
  const externallyFinishedRebase = Effect.fn("BranchStack.externallyFinishedRebase")(function* (
    cwd: string,
    branch: string,
    previous: string,
    current: string,
    parent: string,
  ) {
    if (!(yield* isAncestor(cwd, parent, current))) return false;
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
      if (
        yield* fs.exists(
          yield* text(cwd, ["rev-parse", "--path-format=absolute", "--git-path", marker]),
        )
      )
        return false;
    }
    // Ancestry alone also accepts resets that discard the layer's commits.
    const log = yield* git(
      cwd,
      ["reflog", "show", "--format=%H%x09%gs", "--max-count=100", `refs/heads/${branch}`],
      true,
    );
    if (log.exitCode !== 0) return false;
    const entries = log.stdout
      .trim()
      .split("\n")
      .map((line) => {
        const [sha, ...message] = line.split("\t");
        return { sha, message: message.join("\t") };
      });
    if (entries[0]?.sha !== current) return false;
    const completed = entries.findIndex(
      (entry, index) =>
        entry.message.startsWith("rebase (finish): ") &&
        entry.message.endsWith(` onto ${parent}`) &&
        entries[index + 1]?.sha === previous,
    );
    return (
      completed >= 0 &&
      entries.slice(0, completed).every((entry) => /^commit(?: \([^)]*\))?: /.test(entry.message))
    );
  });
  const assertIdle = Effect.fn("BranchStack.assertIdle")(
    function* (cwd: string, checkGitOperation = true, branches?: readonly string[], base?: string) {
      if (yield* readOperation(cwd))
        return yield* failure(
          cwd,
          "A stack operation is paused. Continue or abort it from the sidebar first.",
        );
      const current = (yield* git(
        cwd,
        ["symbolic-ref", "--quiet", "--short", "HEAD"],
        true,
      )).stdout.trim();
      yield* assertUnclaimed(cwd, branches ?? (current ? [current] : []), base);
      for (const marker of checkGitOperation
        ? ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]
        : []) {
        const filename = yield* text(cwd, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          marker,
        ]);
        if (yield* fs.exists(filename))
          return yield* failure(cwd, "Finish the current Git operation before updating the stack.");
      }
    },
    (
      effect,
      cwd: string,
      _checkGitOperation?: boolean,
      _branches?: readonly string[],
      _base?: string,
    ) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isManagerError(cause)
            ? cause
            : failure(cwd, "Stack metadata could not be accessed.", cause),
        ),
      ),
  );
  const deleteMergedBranches = Effect.fn("BranchStack.deleteMergedBranches")(function* (
    cwd: string,
    journal: Operation,
  ) {
    const removed = Object.entries(journal.deletedBranches ?? {});
    if (removed.length === 0) return;
    const owners = yield* worktrees(cwd);
    const deletions: string[] = [];
    const eligible: string[] = [];
    for (const [branch, sha] of removed) {
      if (owners.has(branch)) continue;
      const actual = (yield* git(
        cwd,
        ["rev-parse", "--verify", `refs/heads/${branch}`],
        true,
      )).stdout.trim();
      if (actual !== sha) continue;
      deletions.push(`delete refs/heads/${branch} ${sha}`);
      eligible.push(branch);
    }
    const deleted =
      deletions.length > 0 &&
      (yield* process
        .run({
          operation: "BranchStack.deleteMergedBranches",
          command: "git",
          cwd,
          args: ["update-ref", "--stdin"],
          stdin: ["start", ...deletions, "prepare", "commit", ""].join("\n"),
        })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
    for (const [branch] of removed) {
      if (deleted && eligible.includes(branch))
        yield* git(cwd, ["config", "--remove-section", `branch.${branch}`], true);
      else yield* git(cwd, ["config", `branch.${branch}.t3-stack-disabled`, "true"], true);
    }
  });
  const run = Effect.fn("BranchStack.run")(function* (
    cwd: string,
    operation: Operation,
    report?: (branch: string) => Effect.Effect<void>,
    afterPush?: AfterPush,
    onProgress?: ProgressReporter,
  ) {
    let journal = operation;
    const oldBranches = Object.keys(journal.originalHeads);
    const progress = reportSteps(onProgress, stackProgress(journal));
    const step = (id: string, state: GitWorkflowStep["state"], label: string) =>
      progress(label, (steps) => steps.map((item) => (item.id === id ? { ...item, state } : item)));
    yield* progress("Preparing stack...");

    while (journal.index < journal.stack.layers.length) {
      const index = journal.index;
      const layer = journal.stack.layers[index]!;
      const parent =
        index === 0
          ? journal.targetBase
          : yield* head(cwd, journal.stack.layers[index - 1]!.branch);
      const current = yield* head(cwd, layer.branch);
      if (journal.installedHeads[layer.branch] !== current)
        return yield* failure(
          cwd,
          `Branch ${layer.branch} changed during the stack operation. Recovery metadata has been kept.`,
        );
      yield* writeOperation(cwd, journal);
      const remoteHead = journal.expectedRemoteHeads[layer.branch];
      if (remoteHead && remoteHead !== current && (yield* isAncestor(cwd, current, remoteHead))) {
        yield* git(cwd, ["checkout", "--quiet", layer.branch]);
        yield* git(cwd, ["merge", "--ff-only", remoteHead]);
        journal = Object.assign({}, journal, {
          installedHeads: Object.assign({}, journal.installedHeads, { [layer.branch]: remoteHead }),
        });
        yield* writeOperation(cwd, journal);
      }
      const parentHead =
        layer.parentHead === parent
          ? parent
          : yield* refreshParentHead(
              cwd,
              layer.branch,
              layer.parentHead,
              parent,
              journal.installedHeads[layer.branch]!,
            );
      if (parentHead !== parent) {
        if (report) yield* report(`Restacking ${layer.branch}...`);
        yield* step(`${layer.branch}:rebase`, "running", `Restacking ${layer.branch}...`);
        yield* git(cwd, ["checkout", "--quiet", layer.branch]);
        yield* runRebase(cwd, layer.branch, parent, ["rebase", "--onto", parent, parentHead]);
      }
      const newHead = yield* head(cwd, layer.branch);
      journal = Object.assign({}, journal, {
        index: index + 1,
        ...(journal.rebasedBranches === undefined
          ? {}
          : {
              rebasedBranches:
                parentHead !== parent
                  ? [...journal.rebasedBranches, layer.branch]
                  : journal.rebasedBranches,
            }),
        installedHeads: { ...journal.installedHeads, [layer.branch]: newHead },
        stack: {
          ...journal.stack,
          layers: journal.stack.layers.map((item, i) =>
            i === index ? { ...item, parentHead: parent } : item,
          ),
        },
      });
      yield* writeOperation(cwd, journal);
      yield* step(
        `${layer.branch}:rebase`,
        parentHead !== parent ? "completed" : "skipped",
        parentHead !== parent ? `Restacked ${layer.branch}` : `${layer.branch} is up to date`,
      );
    }
    if (journal.publishBranches?.length === 0) {
      const returnBranch = Object.hasOwn(journal.deletedBranches ?? {}, journal.originalBranch)
        ? (journal.stack.layers[0]?.branch ?? journal.stack.base)
        : journal.originalBranch;
      const returnOwner = (yield* worktrees(cwd)).get(returnBranch);
      if (!returnOwner || returnOwner === journal.cwd) yield* restoreCheckout(cwd, returnBranch);
      yield* deleteMergedBranches(cwd, journal).pipe(Effect.ignore({ log: true }));
      yield* saveStack(
        cwd,
        {
          ...journal.stack,
          layers: journal.stack.layers.map((layer) => ({
            ...layer,
            remoteHead: journal.expectedRemoteHeads[layer.branch] ?? layer.remoteHead,
          })),
        },
        oldBranches,
      );
      for (const layer of journal.stack.layers)
        yield* git(cwd, ["config", `branch.${layer.branch}.t3-stack-disabled`, "false"]);
      yield* removeOperation(cwd);
      return yield* inspect(cwd);
    }
    if (journal.phase !== "hooks") {
      const branches = journal.publishBranches ?? journal.stack.layers.map((layer) => layer.branch);
      journal = Object.assign({}, journal, {
        phase: "push" as const,
        pushedBranches:
          journal.pushedBranches ??
          branches.filter(
            (branch) => journal.expectedRemoteHeads[branch] !== journal.installedHeads[branch],
          ),
        hookIndex: journal.hookIndex ?? 0,
      });
      yield* writeOperation(cwd, journal);
      yield* restoreCheckout(cwd, journal.originalBranch);
      if (report) yield* report("Pushing stack...");
      yield* progress("Pushing stack...", (steps) =>
        steps.map((item) =>
          item.id.endsWith(":push")
            ? {
                ...item,
                state: journal.pushedBranches?.includes(item.group) ? "running" : "skipped",
              }
            : item,
        ),
      );
      const published = yield* remoteHeads(cwd, journal.stack.remote, branches);
      if (!branches.every((branch) => published[branch] === journal.installedHeads[branch])) {
        yield* git(cwd, [
          "push",
          "--atomic",
          ...branches.map(
            (branch) =>
              `--force-with-lease=refs/heads/${branch}:${journal.expectedRemoteHeads[branch] ?? ""}`,
          ),
          journal.stack.remote,
          ...branches.map((branch) => `${journal.installedHeads[branch]}:refs/heads/${branch}`),
        ]);
      }
      for (const branch of branches) {
        yield* git(cwd, [
          "update-ref",
          `refs/remotes/${journal.stack.remote}/${branch}`,
          journal.installedHeads[branch]!,
        ]);
        yield* git(cwd, ["branch", `--set-upstream-to=${journal.stack.remote}/${branch}`, branch]);
      }
      yield* progress("Stack published", (steps) =>
        steps.map((item) =>
          item.id.endsWith(":push")
            ? {
                ...item,
                state: journal.pushedBranches?.includes(item.group) ? "completed" : "skipped",
              }
            : item.id.endsWith(":hooks") && !journal.pushedBranches?.includes(item.group)
              ? { ...item, state: "skipped" }
              : item,
        ),
      );
      journal = Object.assign({}, journal, { phase: "hooks" as const });
      yield* writeOperation(cwd, journal);
    }
    const hooks = Effect.gen(function* () {
      const branches = journal.pushedBranches ?? [];
      while ((journal.hookIndex ?? 0) < branches.length) {
        const index = journal.hookIndex ?? 0;
        const branch = branches[index]!;
        yield* assertClean(cwd);
        yield* git(cwd, ["checkout", "--quiet", branch]);
        if (report) yield* report(`Running post-push hooks for ${branch}...`);
        yield* step(`${branch}:hooks`, "running", `Running post-push hooks for ${branch}...`);
        const layerIndex = journal.stack.layers.findIndex((layer) => layer.branch === branch);
        const parent = journal.stack.layers[layerIndex - 1]?.branch ?? journal.stack.base;
        yield* git(cwd, ["config", `branch.${branch}.t3-merge-base`, parent]);
        if (afterPush) yield* afterPush(journal.hookCwd ?? cwd, branch);
        journal = Object.assign({}, journal, { hookIndex: index + 1 });
        yield* step(`${branch}:hooks`, "completed", `Finished ${branch}`);
        yield* writeOperation(cwd, journal);
      }
      yield* assertClean(cwd);
      yield* restoreCheckout(cwd, journal.originalBranch);
    });
    yield* hooks.pipe(
      Effect.onError(() =>
        assertClean(cwd).pipe(
          Effect.andThen(restoreCheckout(cwd, journal.originalBranch)),
          Effect.ignore,
        ),
      ),
    );
    const stack = {
      ...journal.stack,
      layers: journal.stack.layers.map((layer) => ({
        ...layer,
        remoteHead:
          !journal.publishBranches || journal.publishBranches.includes(layer.branch)
            ? journal.installedHeads[layer.branch]!
            : layer.remoteHead,
      })),
    };
    yield* saveStack(cwd, stack, oldBranches);
    yield* removeOperation(cwd).pipe(
      Effect.mapError((cause) =>
        failure(cwd, "The stack was pushed, but its recovery journal could not be removed.", cause),
      ),
    );
    return yield* inspect(cwd);
  });
  const update = Effect.fn("BranchStack.update")(
    function* (cwd: string, options: UpdateOptions = {}) {
      yield* assertIdle(cwd);
      const files = yield* paths(cwd);
      const branch = yield* text(cwd, ["symbolic-ref", "--short", "HEAD"]);
      const all = (yield* read(cwd, files.state, SavedState)) ?? [];
      const saved =
        options.stack ?? all.find((stack) => stack.layers.some((layer) => layer.branch === branch));
      if (!saved) return yield* failure(cwd, "Adopt this branch stack before updating it.");
      const publishing = options.publishThrough !== undefined;
      if (options.includeLatestBase && options.onProgress)
        yield* options.onProgress({
          label: "Fetching latest stack base...",
          steps: stackProgress({ stack: saved, index: 0, phase: "rebase", publishBranches: [] }),
        });
      if (options.includeLatestBase && saved.baseRef.startsWith("refs/remotes/")) {
        const ref = saved.baseRef.slice(13);
        const slash = ref.indexOf("/");
        yield* git(cwd, [
          "fetch",
          "--no-tags",
          ref.slice(0, slash),
          `+refs/heads/${ref.slice(slash + 1)}:${saved.baseRef}`,
        ]);
      }
      const mergedBranches = [...(publishing ? (options.mergedBranches ?? []) : [])];
      const deletedBranches: Record<string, string> = {};
      if (!publishing && options.includeLatestBase) {
        const baseTree = yield* text(cwd, ["rev-parse", "--verify", `${saved.baseRef}^{tree}`]);
        for (const layer of saved.layers) {
          const ref = yield* git(
            cwd,
            ["rev-parse", "--verify", `refs/heads/${layer.branch}`],
            true,
          );
          if (ref.exitCode !== 0) break;
          const sha = ref.stdout.trim();
          if (!(yield* isAncestor(cwd, sha, saved.baseRef))) {
            // A squash or rebase merge can contain every change without containing the old tip.
            const merge = yield* git(cwd, ["merge-tree", "--write-tree", saved.baseRef, sha], true);
            if (merge.exitCode !== 0 || merge.stdout.trim() !== baseTree) break;
          }
          mergedBranches.push(layer.branch);
          deletedBranches[layer.branch] = sha;
        }
      }
      if (
        !publishing &&
        !options.includeLatestBase &&
        saved.layers.length === 1 &&
        !mergedBranches.includes(saved.layers[0]!.branch)
      )
        return yield* inspect(cwd, false);
      if (options.onProgress)
        yield* options.onProgress({
          label: "Checking stack branches...",
          steps: stackProgress({
            stack: saved,
            index: 0,
            phase: "rebase",
            ...(options.publishThrough === undefined ? { publishBranches: [] } : {}),
          }),
        });
      let first = 0;
      while (first < saved.layers.length && mergedBranches.includes(saved.layers[first]!.branch))
        first++;
      if (first === saved.layers.length && publishing)
        return yield* failure(
          cwd,
          "Every layer has merged. Untrack this completed stack from the sidebar.",
        );
      let layers = saved.layers.slice(first);
      const localHeads = new Map(
        (yield* text(cwd, [
          "for-each-ref",
          "--format=%(refname:strip=2) %(objectname)",
          ...layers.map((layer) => `refs/heads/${layer.branch}`),
        ]))
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [name, sha] = line.split(" ");
            return [name!, sha!] as const;
          }),
      );
      let boundary: string | undefined;
      const surviving = layers.flatMap((layer) => {
        boundary ??= layer.parentHead;
        if (!localHeads.has(layer.branch)) return [];
        const kept = { ...layer, parentHead: boundary };
        boundary = undefined;
        return [kept];
      });
      if (surviving.length !== layers.length) {
        if (surviving.length === 0)
          return yield* failure(
            cwd,
            "No stack branches remain. Refresh the stack before retrying.",
          );
        yield* saveStack(
          cwd,
          { ...saved, layers: [...saved.layers.slice(0, first), ...surviving] },
          saved.layers.map((layer) => layer.branch),
        );
        for (const [index, layer] of surviving.entries()) {
          const previous = layers.findIndex((item) => item.branch === layer.branch);
          const oldParent = layers[previous - 1]?.branch ?? saved.base;
          const parent = surviving[index - 1]?.branch ?? saved.base;
          if (oldParent !== parent)
            yield* git(cwd, ["config", `branch.${layer.branch}.t3-merge-base`, parent]);
        }
        layers = surviving;
      }
      const root = yield* text(cwd, ["rev-parse", "--show-toplevel"]);
      const publishIndex =
        options.publishThrough === undefined
          ? layers.length - 1
          : layers.findIndex((layer) => layer.branch === options.publishThrough);
      if (publishing && publishIndex < 0)
        return yield* failure(cwd, "The publish branch is not in this stack.");
      const publishLayers = publishing ? layers.slice(0, publishIndex + 1) : [];
      const remote: Record<string, string | null> = publishing
        ? yield* remoteHeads(
            cwd,
            saved.remote,
            publishLayers.map((layer) => layer.branch),
          )
        : {};
      const conflictingBranches: string[] = [];
      for (const layer of publishLayers) {
        const remoteHead = remote[layer.branch];
        const localHead = yield* head(cwd, layer.branch);
        if (remoteHead && remoteHead !== localHead) {
          yield* git(cwd, [
            "fetch",
            "--no-tags",
            saved.remote,
            `+refs/heads/${layer.branch}:refs/remotes/${saved.remote}/${layer.branch}`,
          ]);
          const fetched = yield* text(cwd, [
            "rev-parse",
            `refs/remotes/${saved.remote}/${layer.branch}`,
          ]);
          if (fetched !== remoteHead)
            return yield* failure(
              cwd,
              `Remote branch ${layer.branch} moved while fetching. Retry the stack update.`,
            );
        }
        if (
          !options.forceWithLease &&
          remoteHead !== layer.remoteHead &&
          remoteHead !== localHead &&
          !(remoteHead && (yield* isAncestor(cwd, localHead, remoteHead)))
        ) {
          conflictingBranches.push(layer.branch);
        }
      }
      if (conflictingBranches.length > 0) {
        return yield* new GitManagerError({
          operation: "stack",
          cwd,
          reason: "force-push-required",
          detail: `Remote ${conflictingBranches.length === 1 ? "branch" : "branches"} ${conflictingBranches.join(", ")} changed since the last stack sync. Confirm a force push with lease to overwrite remote history for this stack.`,
        });
      }

      if (!options.includeLatestBase && first > 0) {
        if (saved.baseRef.startsWith("refs/remotes/")) {
          const ref = saved.baseRef.slice(13);
          const slash = ref.indexOf("/");
          yield* git(cwd, [
            "fetch",
            "--no-tags",
            ref.slice(0, slash),
            `+refs/heads/${ref.slice(slash + 1)}:${saved.baseRef}`,
          ]);
        }
      }
      const baseHead =
        options.includeLatestBase || first > 0
          ? yield* text(cwd, ["rev-parse", "--verify", `${saved.baseRef}^{commit}`])
          : layers[0]!.parentHead;
      const originalHeads: Record<string, string> = { ...deletedBranches };
      for (const layer of layers) originalHeads[layer.branch] = localHeads.get(layer.branch)!;
      layers = yield* Effect.forEach(layers, (layer, index) => {
        const parent = index === 0 ? baseHead : originalHeads[layers[index - 1]!.branch]!;
        if (index === 0 && !options.includeLatestBase && first === 0) return Effect.succeed(layer);
        return refreshParentHead(
          cwd,
          layer.branch,
          layer.parentHead,
          parent,
          originalHeads[layer.branch]!,
        ).pipe(Effect.map((parentHead) => ({ ...layer, parentHead })));
      });
      const targetBase = options.includeLatestBase || first > 0 ? baseHead : layers[0]!.parentHead;
      if (
        !publishing &&
        first === 0 &&
        layers.every(
          (layer, index) =>
            layer.parentHead ===
            (index === 0 ? targetBase : originalHeads[layers[index - 1]!.branch]),
        )
      ) {
        if (options.onProgress)
          yield* options.onProgress({
            label: "Stack is up to date",
            steps: stackProgress({
              stack: { ...saved, layers },
              index: layers.length,
              phase: "rebase",
              rebasedBranches: [],
              publishBranches: [],
            }),
          });
        return yield* inspect(cwd, false);
      }
      yield* assertClean(cwd);
      const owners = yield* worktrees(cwd);
      let parentWillRebase = false;
      let parent = targetBase;
      const lastExternalLayer = layers.findLastIndex((layer) => {
        const owner = owners.get(layer.branch);
        return owner !== undefined && owner !== root;
      });
      for (const layer of layers.slice(0, lastExternalLayer + 1)) {
        const current = originalHeads[layer.branch]!;
        const remoteHead = remote[layer.branch];
        const effectiveHead =
          remoteHead && remoteHead !== current && (yield* isAncestor(cwd, current, remoteHead))
            ? remoteHead
            : current;
        const boundary = yield* refreshParentHead(
          cwd,
          layer.branch,
          layer.parentHead,
          parent,
          effectiveHead,
        );
        const willRebase: boolean = parentWillRebase || boundary !== parent;
        const willPublish =
          options.publishThrough !== undefined &&
          publishLayers.some((item) => item.branch === layer.branch) &&
          remoteHead !== effectiveHead;
        const owner = owners.get(layer.branch);
        if (owner && owner !== root && (willRebase || effectiveHead !== current || willPublish))
          return yield* failure(
            cwd,
            `Stack branch ${layer.branch} is checked out at ${owner}. Move that checkout off the branch before restacking.`,
          );
        parentWillRebase = willRebase;
        parent = effectiveHead;
      }
      const journal: Operation = {
        cwd: root,
        originalBranch: branch,
        ...(Object.keys(deletedBranches).length > 0 ? { deletedBranches } : {}),
        stack: { ...saved, layers },
        index: 0,
        phase: "rebase",
        rebasedBranches: [],
        originalHeads,
        installedHeads: originalHeads,
        expectedRemoteHeads: remote,
        publishBranches:
          options.publishThrough === undefined ? [] : publishLayers.map((layer) => layer.branch),
        targetBase,
        hookCwd: cwd,
      };
      const stamp = yield* text(cwd, ["rev-parse", "HEAD"]);
      for (const [index, sha] of Object.values(originalHeads).entries())
        yield* git(cwd, [
          "update-ref",
          `refs/t3/stack-backup/${stamp}/${path.basename(files.journal, ".json")}/${index}`,
          sha,
        ]);
      const encoded = yield* encodeJson(journal);
      yield* withWorkspaceLease(
        files.state,
        Effect.gen(function* () {
          yield* assertIdle(cwd, true, Object.keys(originalHeads), saved.base);
          yield* fs.makeDirectory(files.operations, { recursive: true });
          yield* fs.writeFileString(files.journal, encoded, { flag: "wx", mode: 0o600 });
        }),
      );
      return yield* run(cwd, journal, options.report, options.afterPush, options.onProgress);
    },
    (effect, cwd: string, _options?: UpdateOptions) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isManagerError(cause)
            ? cause
            : failure(cwd, "Stack metadata could not be accessed.", cause),
        ),
      ),
  );
  const manage = Effect.fn("BranchStack.manage")(
    function* (
      input: GitStackManageInput,
      mergedBranches: readonly string[] = [],
      afterPush?: AfterPush,
      onProgress?: ProgressReporter,
      nameLayer?: NameLayer,
    ) {
      const { cwd } = input;
      if (input.splitPoints && input.action !== "adopt" && input.action !== "edit")
        return yield* failure(cwd, "Split points can only be saved when editing layers.");
      const files = yield* paths(cwd);
      if (input.expectedBranch !== undefined) {
        const current =
          (yield* git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], true)).stdout.trim() ||
          null;
        if (current !== input.expectedBranch)
          return yield* failure(cwd, "The checkout changed. Refresh the stack before retrying.");
      }
      const pending = yield* readOperation(cwd);
      if (input.action === "continue" || input.action === "abort") {
        if (!pending) {
          yield* assertIdle(cwd, false);
          return yield* failure(cwd, "There is no paused stack operation.");
        }
        if (pending.cwd !== (yield* text(cwd, ["rev-parse", "--show-toplevel"])))
          return yield* failure(cwd, `Resume this stack operation from ${pending.cwd}.`);
        if (input.action === "abort") {
          if (yield* isRebasing(cwd)) yield* git(cwd, ["rebase", "--abort"]);
          yield* assertClean(cwd);
          const current = yield* text(cwd, ["symbolic-ref", "--short", "HEAD"]);
          for (const [branch, sha] of Object.entries(pending.originalHeads)) {
            const actual = (yield* git(
              cwd,
              ["rev-parse", "--verify", `refs/heads/${branch}`],
              true,
            )).stdout.trim();
            if (!actual && Object.hasOwn(pending.deletedBranches ?? {}, branch)) continue;
            if (actual !== sha && actual !== pending.installedHeads[branch])
              return yield* failure(
                cwd,
                `Branch ${branch} changed since the stack paused. Recovery metadata has been kept.`,
              );
          }
          for (const [branch, sha] of Object.entries(pending.originalHeads)) {
            const actual = (yield* git(
              cwd,
              ["rev-parse", "--verify", `refs/heads/${branch}`],
              true,
            )).stdout.trim();
            if (!actual && Object.hasOwn(pending.deletedBranches ?? {}, branch)) {
              yield* git(cwd, ["update-ref", `refs/heads/${branch}`, sha, ""]);
              continue;
            }
            if (actual !== sha && actual !== pending.installedHeads[branch])
              return yield* failure(
                cwd,
                `Branch ${branch} changed since the stack paused. Recovery metadata has been kept.`,
              );
            if (branch === current) yield* git(cwd, ["reset", "--keep", sha]);
            else yield* git(cwd, ["update-ref", `refs/heads/${branch}`, sha, actual]);
          }
          yield* restoreCheckout(cwd, pending.originalBranch);
          yield* removeOperation(cwd);
          return yield* inspect(cwd);
        }
        let resumed = pending;
        if (pending.phase === "rebase" && pending.index < pending.stack.layers.length) {
          const layer = pending.stack.layers[pending.index]!;
          const branch = layer.branch;
          const parentBranch = pending.stack.layers[pending.index - 1]?.branch;
          const parent = parentBranch ? yield* head(cwd, parentBranch) : pending.targetBase;
          if (parentBranch && parent !== pending.installedHeads[parentBranch])
            return yield* failure(
              cwd,
              `Parent branch ${parentBranch} changed since the stack paused. Recovery metadata has been kept.`,
            );
          let completed = false;
          if (yield* isRebasing(cwd)) {
            if (onProgress)
              yield* onProgress({
                label: `Continuing rebase of ${branch}...`,
                steps: stackProgress(pending).map((step) =>
                  step.id === `${branch}:rebase` ? { ...step, state: "running" } : step,
                ),
              });
            yield* runRebase(cwd, branch, parent, ["rebase", "--continue"]);
            completed = true;
          } else {
            yield* assertClean(cwd);
            const current = yield* head(cwd, branch);
            if (current !== pending.installedHeads[branch]) {
              if (
                !(yield* externallyFinishedRebase(
                  cwd,
                  branch,
                  pending.installedHeads[branch]!,
                  current,
                  parent,
                ))
              )
                return yield* failure(
                  cwd,
                  `Branch ${branch} changed during the stack operation. Recovery metadata has been kept.`,
                );
              completed = true;
            }
          }
          if (completed) {
            resumed = {
              ...pending,
              index: pending.index + 1,
              ...(pending.rebasedBranches === undefined
                ? {}
                : {
                    rebasedBranches: [...pending.rebasedBranches, layer.branch],
                  }),
              installedHeads: {
                ...pending.installedHeads,
                [layer.branch]: yield* head(cwd, layer.branch),
              },
              stack: {
                ...pending.stack,
                layers: pending.stack.layers.map((item, i) =>
                  i === pending.index ? { ...item, parentHead: parent } : item,
                ),
              },
            };
            yield* writeOperation(cwd, resumed);
          }
        }
        return yield* run(cwd, resumed, undefined, afterPush, onProgress);
      }
      if (input.action === "update")
        return yield* update(cwd, {
          includeLatestBase: input.includeLatestBase,
          mergedBranches,
          ...(afterPush ? { afterPush } : {}),
          ...(onProgress ? { onProgress } : {}),
        });
      yield* assertIdle(cwd);
      const status = yield* inspect(cwd);
      if (input.action === "untrack") {
        yield* assertUnclaimed(
          cwd,
          status.layers.map((layer) => layer.branch),
          status.base,
        );
        for (const layer of status.layers)
          yield* git(cwd, ["config", `branch.${layer.branch}.t3-stack-disabled`, "true"]);
        yield* withWorkspaceLease(
          files.state,
          Effect.gen(function* () {
            yield* assertUnclaimed(
              cwd,
              status.layers.map((layer) => layer.branch),
              status.base,
            );
            const all = (yield* read(cwd, files.state, SavedState)) ?? [];
            yield* write(
              cwd,
              files.state,
              all.filter(
                (stack) =>
                  !stack.layers.some((layer) =>
                    status.layers.some((item) => item.branch === layer.branch),
                  ),
              ),
            );
          }),
        );
        return yield* inspect(cwd);
      }
      yield* assertIdle(cwd);
      if (input.action === "edit" && !status.managed)
        return yield* failure(cwd, "Adopt this branch stack before editing its layers.");
      const missingBranches = new Set(
        status.layers.filter((layer) => layer.headSha === null).map((layer) => layer.branch),
      );
      const branches = (input.branches ?? status.layers.map((layer) => layer.branch)).filter(
        (branch) => !missingBranches.has(branch),
      );
      const base = input.base ?? status.base;
      const currentBranch = yield* text(cwd, ["symbolic-ref", "--short", "HEAD"]);
      if (!branches.includes(currentBranch))
        return yield* failure(cwd, "Include the checked-out branch in the adopted stack.");
      if (
        branches.length === 0 ||
        new Set(branches).size !== branches.length ||
        branches.includes(base)
      )
        return yield* failure(
          cwd,
          "Choose distinct stack branches in order, excluding the base branch.",
        );
      yield* assertUnclaimed(
        cwd,
        [...status.layers.map((layer) => layer.branch), ...branches],
        base,
      );
      for (const branch of [base, ...branches]) {
        if ((yield* git(cwd, ["check-ref-format", "--branch", branch], true)).exitCode !== 0)
          return yield* failure(cwd, "A stack branch name is invalid.");
        if (branch !== base) yield* head(cwd, branch);
      }
      const all = (yield* read(cwd, files.state, SavedState)) ?? [];
      const localBranches = new Set(
        (yield* text(cwd, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"]))
          .split("\n")
          .filter(Boolean),
      );
      const survivingStack = (stack: Stack) => ({
        ...stack,
        layers: stack.layers.filter((layer) => localBranches.has(layer.branch)),
      });
      const overlaps = all.filter((stack) =>
        stack.layers.some((layer) => branches.includes(layer.branch)),
      );
      const extension =
        overlaps.find((stack) => stack.layers.some((layer) => layer.branch === currentBranch)) ??
        overlaps[0];
      const existing =
        input.action === "edit"
          ? all.find((stack) => stack.layers.some((layer) => layer.branch === currentBranch))
          : extension && extendsStack(survivingStack(extension), base, branches)
            ? extension
            : undefined;
      if (
        overlaps.some(
          (stack) =>
            stack !== existing && !isLowerStack(survivingStack(stack), branches, currentBranch),
        )
      )
        return yield* failure(
          cwd,
          "A branch is already managed in another stack. Untrack that stack first.",
        );
      const remote = existing?.remote ?? status.remote;
      const prefixLength = existing ? branches.length - existing.layers.length : 0;
      const prepending =
        input.action === "edit" &&
        existing !== undefined &&
        base === existing.base &&
        prefixLength > 0 &&
        existing.layers.every((layer, index) => branches[prefixLength + index] === layer.branch);
      const restack =
        prepending &&
        !(yield* isAncestor(
          cwd,
          `refs/heads/${branches[prefixLength - 1]}`,
          `refs/heads/${branches[prefixLength]}`,
        ));
      if (restack && input.splitPoints)
        return yield* failure(cwd, "Add bottom branches and split commits in separate edits.");
      if (
        restack &&
        (yield* isAncestor(
          cwd,
          `refs/heads/${existing.layers[0]!.branch}`,
          `refs/heads/${branches[prefixLength - 1]}`,
        ))
      )
        return yield* failure(
          cwd,
          "A bottom branch cannot be a descendant of the existing first layer.",
        );
      const tracking = (yield* text(cwd, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        `refs/remotes/${remote}/`,
      ]))
        .split("\n")
        .map((line) => line.split(" "));
      const heads = new Map(tracking.map(([ref, sha]) => [ref, sha]));
      const settings = yield* defaults(cwd, branches[0]!);
      const remoteBase = `refs/remotes/${settings.baseRemote}/${base}`;
      const exists = (yield* git(cwd, ["rev-parse", "--verify", remoteBase], true)).exitCode === 0;
      const baseRef =
        existing?.base === base ? existing.baseRef : exists ? remoteBase : `refs/heads/${base}`;
      const layers: Stack["layers"][number][] = [];
      for (const [index, branch] of branches.entries()) {
        const parent = index === 0 ? baseRef : `refs/heads/${branches[index - 1]}`;
        const parentTip = yield* text(cwd, ["rev-parse", "--verify", `${parent}^{commit}`]);
        if (
          index > 0 &&
          !(restack && index >= prefixLength) &&
          !(yield* isAncestor(cwd, parentTip, `refs/heads/${branch}`))
        )
          return yield* failure(
            cwd,
            `Branch ${branch} is not based on ${branches[index - 1]}. Restack it with its current manager before adopting it.`,
          );
        const owner = overlaps.find(
          (stack) =>
            stack.remote === remote && stack.layers.some((layer) => layer.branch === branch),
        );
        const previousIndex = owner?.layers.findIndex((layer) => layer.branch === branch) ?? -1;
        const previous = owner?.layers[previousIndex];
        const previousParent = owner?.layers[previousIndex - 1]?.branch;
        const parentHead =
          restack && index >= prefixLength
            ? previous!.parentHead
            : index === 0 && previous && previousParent && mergedBranches.includes(previousParent)
              ? yield* refreshParentHead(
                  cwd,
                  branch,
                  previous.parentHead,
                  parentTip,
                  yield* head(cwd, branch),
                )
              : index === 0
                ? yield* text(cwd, ["merge-base", parent, `refs/heads/${branch}`])
                : parentTip;
        layers.push({
          branch,
          parentHead,
          remoteHead: previous
            ? previous.remoteHead
            : (heads.get(`refs/remotes/${remote}/${branch}`) ?? null),
        });
      }
      if (restack)
        return yield* update(cwd, {
          stack: { base, baseRef, remote, layers },
          ...(onProgress ? { onProgress } : {}),
        });
      const created: { branch: string; sha: string }[] = [];
      const originalHeads = input.splitPoints
        ? yield* Effect.forEach(layers, (layer) =>
            head(cwd, layer.branch).pipe(Effect.map((sha) => ({ branch: layer.branch, sha }))),
          )
        : [];
      if (input.splitPoints) {
        const index = layers.findIndex((layer) => layer.branch === currentBranch);
        const layer = layers[index]!;
        const currentHead = originalHeads[index]!.sha;
        if (!input.expectedHeadSha || currentHead !== input.expectedHeadSha)
          return yield* failure(cwd, "The branch changed. Reopen Edit layers before splitting it.");
        const commits = (yield* text(cwd, [
          "rev-list",
          "--first-parent",
          "--reverse",
          `${layer.parentHead}..${currentHead}`,
        ]))
          .split("\n")
          .filter(Boolean);
        let previousIndex = -1;
        for (const point of input.splitPoints) {
          const position = commits.indexOf(point);
          if (position <= previousIndex || position === commits.length - 1)
            return yield* failure(
              cwd,
              "Choose ordered commit boundaries within the current layer, before its tip.",
            );
          previousIndex = position;
        }
        if (layers.length + input.splitPoints.length > 50)
          return yield* failure(cwd, "A stack can contain at most 50 layers.");
        if (!nameLayer) return yield* failure(cwd, "Branch naming is unavailable.");
        let parentHead = layer.parentHead;
        const lowerLayers: Stack["layers"][number][] = [];
        for (const point of input.splitPoints) {
          const branch = yield* nameLayer(parentHead, point);
          if (
            branches.includes(branch) ||
            branch === base ||
            (yield* git(cwd, ["check-ref-format", "--branch", branch], true)).exitCode !== 0
          )
            return yield* failure(
              cwd,
              "The generated branch name is invalid or already used in this stack.",
            );
          created.push({ branch, sha: point });
          branches.splice(index + lowerLayers.length, 0, branch);
          lowerLayers.push({ branch, parentHead, remoteHead: null });
          parentHead = point;
        }
        layers.splice(index, 1, ...lowerLayers, { ...layer, parentHead });
      }
      const configure = Effect.gen(function* () {
        for (const layer of existing?.layers ?? []) {
          if (!branches.includes(layer.branch))
            yield* git(cwd, ["config", `branch.${layer.branch}.t3-stack-disabled`, "true"]);
        }
        for (const layer of layers)
          yield* git(cwd, ["config", `branch.${layer.branch}.t3-stack-disabled`, "false"]);
      });
      const save = saveStack(
        cwd,
        { base, baseRef, remote, layers },
        overlaps.flatMap((stack) => stack.layers.map((layer) => layer.branch)),
      );
      if (created.length > 0) {
        if ((yield* text(cwd, ["symbolic-ref", "--short", "HEAD"])) !== currentBranch)
          return yield* failure(
            cwd,
            "The checkout changed. Reopen Edit layers before splitting it.",
          );
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* process.run({
              operation: "BranchStack.splitLayers",
              command: "git",
              cwd,
              args: ["update-ref", "--create-reflog", "--stdin"],
              stdin: [
                "start",
                ...originalHeads.map(({ branch, sha }) => `verify refs/heads/${branch} ${sha}`),
                ...created.map(({ branch, sha }) => `create refs/heads/${branch} ${sha}`),
                "prepare",
                "commit",
                "",
              ].join("\n"),
            });
            yield* configure.pipe(
              Effect.andThen(save),
              Effect.onError(() =>
                Effect.forEach(created, ({ branch, sha }) =>
                  git(cwd, ["update-ref", "-d", `refs/heads/${branch}`, sha], true).pipe(
                    Effect.orDie,
                  ),
                ),
              ),
            );
          }),
        );
      } else {
        yield* save;
        yield* configure;
      }
      return yield* inspect(cwd);
    },
    (
      effect,
      input: GitStackManageInput,
      _mergedBranches?: readonly string[],
      _afterPush?: AfterPush,
      _onProgress?: ProgressReporter,
      _nameLayer?: NameLayer,
    ) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isManagerError(cause)
            ? cause
            : failure(input.cwd, "Stack metadata could not be accessed.", cause),
        ),
      ),
  );
  const pushCurrent = Effect.fn("BranchStack.pushCurrent")(
    function* (cwd: string, branch: string, forceWithLease = false) {
      yield* assertIdle(cwd);
      const files = yield* paths(cwd);
      const saved = (yield* read(cwd, files.state, SavedState)) ?? [];
      const stack = saved.find((item) => item.layers.some((layer) => layer.branch === branch));
      if (!stack) return yield* failure(cwd, "The stack changed. Refresh before publishing.");
      const layer = stack.layers.find((item) => item.branch === branch)!;
      const sha = yield* head(cwd, branch);
      const remote = yield* remoteHeads(cwd, stack.remote, [branch]);
      if (remote[branch] === sha) return { status: "skipped_up_to_date" as const, branch };
      yield* git(cwd, [
        "push",
        ...(forceWithLease
          ? [`--force-with-lease=refs/heads/${branch}:${layer.remoteHead ?? ""}`]
          : []),
        stack.remote,
        `${sha}:refs/heads/${branch}`,
      ]);
      yield* git(cwd, ["update-ref", `refs/remotes/${stack.remote}/${branch}`, sha]);
      yield* git(cwd, ["branch", `--set-upstream-to=${stack.remote}/${branch}`, branch]);
      yield* saveStack(
        cwd,
        {
          ...stack,
          layers: stack.layers.map((item) =>
            item.branch === branch ? { ...item, remoteHead: sha } : item,
          ),
        },
        stack.layers.map((item) => item.branch),
      );
      return { status: "pushed" as const, branch, upstreamBranch: `${stack.remote}/${branch}` };
    },
    (effect, cwd: string, _branch: string, _forceWithLease?: boolean) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isManagerError(cause)
            ? cause
            : failure(cwd, "The stack push could not be completed.", cause),
        ),
      ),
  );
  return { inspect, manage, update, assertIdle, pushCurrent, canAutoTrack, refreshParentHead };
});
