/* oxlint-disable effecttsgo/node-builtin-import -- host checkpoint boundary coordinates routed repo paths directly */
/**
 * A routed project's checkpoints (fork/adr/0006, PR 2b), in the host's own repository, never in or through the VM's
 * .git. A capture reads the folder as data and imports it (hostRepository.ts), but for what git ignores there; each
 * read-back runs against that repository; the shortcuts that read the project in place give way to a capture; a
 * restore is refused until it runs in the VM (PR 3). A folder no route names goes to the driver's own operations.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  VcsProcessExitError,
  VcsProcessMissingExitCodeError,
  VcsProcessOutputLimitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as VcsDriver from "../vcs/VcsDriver.ts";
import { CALL_DEADLINE_MS, gitVersionVerdict, isWorktreeOf, objectFormatOf } from "./hostGit.ts";
import {
  captureWorkTree,
  durableWrite,
  git,
  holdCaptureTurn,
  hostRepositoryPath,
  makeHostRepository,
} from "./hostRepository.ts";
import { routedProjectOf, type Routed } from "./vmScope.ts";
import type { WorkTreeBounds } from "./vmWorkTree.ts";

const REFUSED = 78;

// What a capture may read of a folder, which it holds whole until it's imported: past any of it, the capture is refused.
const CAPTURE_BOUNDS: WorkTreeBounds = {
  fileBytes: 64 * 1024 * 1024,
  entries: 200_000,
  totalBytes: 1024 * 1024 * 1024,
};

interface HostPlace {
  readonly route: Routed;
  /** The real folder the call names, as it was placed: the one git lists and the capture reads. */
  readonly at: string;
  /** Whether it's in the route's folders, which its VM reaches, or a worktree of its repository elsewhere. */
  readonly reachable: boolean;
  /** The host's own repository for the route's project. */
  readonly gitDir: string;
}

const refusal = (operation: string, cwd: string, reason: string) =>
  new VcsProcessExitError({
    operation,
    command: "git",
    cwd,
    exitCode: REFUSED,
    detail: `invz-vm: ${reason}`,
  });

interface Call {
  readonly operation: string;
  readonly cwd: string;
}

/**
 * `git args` in the host's own repository at `gitDir`, for `call`, as VcsProcess runs the driver's own git: within its
 * deadline, a timeout past it; one that couldn't start, or was stopped, an error, never an answer.
 */
const ran = Effect.fnUntraced(function* (
  call: Call,
  gitDir: string,
  args: ReadonlyArray<string>,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly stdoutBytes?: number;
    readonly memoryBytes?: number | undefined;
  } = {},
) {
  const named = args.find((arg, index) => !arg.startsWith("-") && args[index - 1] !== "-c");
  const command = named === undefined ? "git" : `git ${named}`;
  const run = yield* git(
    gitDir,
    args,
    undefined,
    options.env ?? {},
    options.stdoutBytes,
    options.memoryBytes,
  ).pipe(Effect.timeoutOption(Duration.millis(CALL_DEADLINE_MS)));
  if (Option.isNone(run)) {
    return yield* new VcsProcessTimeoutError({ ...call, command, timeoutMs: CALL_DEADLINE_MS });
  }
  const { code, pid, stderr } = run.value;
  if (code === null) {
    return yield* pid === undefined
      ? new VcsProcessSpawnError({ ...call, command, cause: stderr })
      : new VcsProcessMissingExitCodeError({ ...call, command });
  }
  return { ...run.value, code };
});

/**
 * `ref`'s commit in the host's own repository at `gitDir`, as the driver's own lookup reads it: null where git says
 * there's none (exit 1, with no error), an error where it can't say.
 */
const commitOf = Effect.fnUntraced(function* (call: Call, gitDir: string, ref: string) {
  const run = yield* ran(call, gitDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    env: { LC_ALL: "C" },
  });
  const failed = run.stderr.split("\n").some((line) => /^(error|fatal):/.test(line));
  if (run.code === 1 && !failed) return null;
  if (run.code !== 0) {
    return yield* new VcsProcessExitError({
      ...call,
      command: "git rev-parse",
      exitCode: run.code,
      detail: run.stderr.trim() || "git rev-parse failed",
    });
  }
  const commit = run.stdout.toString("utf8").trim();
  return commit === "" ? null : commit;
});

/** A git the host's repository ran past VcsProcess's deadline (hostRepository.ts), as the timeout VcsProcess gives. */
const late = (operation: string, cwd: string, command: string) =>
  new VcsProcessTimeoutError({
    operation,
    cwd,
    command: `git ${command}`,
    timeoutMs: CALL_DEADLINE_MS,
  });

/** `ref`'s commit, its tree and its time, as commitOf reads it. */
const capturedOf = Effect.fnUntraced(function* (call: Call, gitDir: string, ref: string) {
  const commit = yield* commitOf(call, gitDir, ref);
  if (commit === null) return null;
  const run = yield* ran(call, gitDir, ["log", "--no-walk", "--format=%T %ct", commit, "--"]);
  const [tree = "", capturedAt = ""] = run.stdout.toString("utf8").trim().split(" ");
  if (run.code !== 0 || tree === "") {
    return yield* new VcsProcessExitError({
      ...call,
      command: "git log",
      exitCode: run.code,
      detail: run.stderr.trim() || `${ref}'s commit ${commit} can't be read`,
    });
  }
  return { commit, tree, capturedAt };
});

/**
 * Whether the folder at `path` is a repository nested in the project (a .git of its own, which the checkpoint service
 * captures apart): its files stay out of the parent's checkpoint, where the driver recorded no more than a gitlink.
 */
const nested = (path: string) => {
  try {
    NodeFS.lstatSync(NodePath.join(path, ".git"));
    return true;
  } catch {
    return false;
  }
};

/** Whether `gitDir` is a host repository yet: none before the project's first capture. */
const made = (gitDir: string) => NodeFS.existsSync(NodePath.join(gitDir, "HEAD"));

// The VM's HEAD as the host's own repository last fetched it (hostRepository.ts): which files the project tracks.
const VM_HEAD = "refs/invz/vm/HEAD";
/**
 * The most the listing of what a capture keeps may say: its 200,000 entries (CAPTURE_BOUNDS) at 167 bytes a path on
 * average, 32 MiB. Past it, or past those entries, the capture is refused.
 */
export const ListingBytes = Context.Reference<number>("t3/fork/HostCheckpoints/ListingBytes", {
  defaultValue: () => 32 * 1024 * 1024,
});

/**
 * The most data memory (RLIMIT_DATA) the gits listing what a routed capture keeps may take, on Linux: the read-tree of
 * the VM's HEAD into its index, and the listing, whose rule files of short lines cost far more than their bytes, each
 * folder's held while it lists the next. Past it git fails, and the capture is refused.
 */
export const ListingMemory = Context.Reference<number>("t3/fork/HostCheckpoints/ListingMemory", {
  defaultValue: () => 1024 * 1024 * 1024,
});

/** The first lines of what git said: a refusal shows a few of the names a VM chose, never all of them. */
const firstLines = (said: string) => said.trim().split("\n").slice(0, 3).join("\n");

// What git says, in the C locale, of a rule file it couldn't read. A link is the one reason a listing goes on: git
// declines to follow one where a worktree's .gitignore is, by design.
const UNREAD_RULES = /^warning: unable to access '.*': (.*)$/;
const LINK_NOT_FOLLOWED = "Too many levels of symbolic links";

/**
 * Which paths in `at`, a routed project's folder, a capture keeps, as `git add -A` would: tracked by the VM's HEAD as last
 * fetched (an index the host reads from it), or untracked and not ignored. The one git that reads the folder, never its
 * .git (fork/adr/0006). Past its deadline it's a timeout; past its bounds, or where git couldn't read a rule, refused.
 */
const keptIn = Effect.fnUntraced(function* (
  call: Call,
  gitDir: string,
  at: string,
  memoryBytes: number | undefined,
  listingBytes: number,
) {
  const version = yield* ran(call, gitDir, ["--version"]);
  const tooOld = gitVersionVerdict(
    version.stdout.toString("utf8").trim() || version.stderr.trim(),
  ).captureTooOld;
  if (tooOld !== null) return { kind: "refused", reason: tooOld } as const;
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => NodePath.join(gitDir, `invz-kept-${NodeCrypto.randomUUID()}.index`)),
    (index) =>
      Effect.gen(function* () {
        // None before a fetch: then no file is tracked, and one an ignore names is left out with the rest. Asked by the
        // ref alone, as a ref whose tree is gone resolves no more than one that isn't there.
        const head = yield* ran(call, gitDir, ["show-ref", "--verify", "--quiet", VM_HEAD]);
        if (head.code !== 0 && head.code !== 1) {
          return {
            kind: "refused",
            reason: `whether the VM's HEAD was fetched can't be told: ${firstLines(head.stderr)}`,
          } as const;
        }
        if (head.code === 0) {
          const read = yield* ran(call, gitDir, ["read-tree", `${VM_HEAD}^{tree}`], {
            env: { GIT_INDEX_FILE: index },
            memoryBytes,
          });
          if (read.code !== 0) {
            return {
              kind: "refused",
              reason: `the VM's HEAD, as last fetched, can't be read: ${firstLines(read.stderr)}`,
            } as const;
          }
        }
        const listed = yield* ran(
          call,
          gitDir,
          [
            "-c",
            "core.untrackedCache=false",
            "-c",
            "core.sparseCheckout=false",
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
          ],
          {
            env: { GIT_WORK_TREE: at, GIT_INDEX_FILE: index, LC_ALL: "C" },
            stdoutBytes: listingBytes,
            memoryBytes,
          },
        );
        // A warning past what's kept could be one this check refuses for.
        if (listed.stderrDropped > 0) {
          return {
            kind: "refused",
            reason: `git said more on stderr than is kept while it listed what a capture of ${at} keeps, so what it couldn't read can't be told`,
          } as const;
        }
        const unread = listed.stderr
          .split("\n")
          .map((line) => UNREAD_RULES.exec(line))
          .filter((match) => match !== null && match[1] !== LINK_NOT_FOLLOWED);
        if (unread.length > 0) {
          return {
            kind: "refused",
            reason: `git couldn't read ${unread.length} of the rules for what's ignored in ${at}, so what it ignores can't be told: ${firstLines(unread.map((match) => match![0]).join("\n"))}`,
          } as const;
        }
        if (listed.code !== 0) {
          return {
            kind: "refused",
            reason: `the paths a capture of ${at} keeps weren't listed: ${firstLines(listed.stderr)}`,
          } as const;
        }
        // Any line but a whole warning of a link not followed, a newline in a name splitting a warning among them.
        const unknown = listed.stderr
          .split("\n")
          .filter((line) => line !== "" && UNREAD_RULES.exec(line)?.[1] !== LINK_NOT_FOLLOWED);
        if (unknown.length > 0) {
          return {
            kind: "refused",
            reason: `git said what this check can't read while it listed what a capture of ${at} keeps, so what it couldn't read can't be told: ${firstLines(unknown.join("\n"))}`,
          } as const;
        }
        if (listed.stdoutDropped > 0) {
          return {
            kind: "refused",
            reason: `git keeps more paths in ${at} than ${listingBytes} bytes may list`,
          } as const;
        }
        // Each folder a kept file is in is kept, that the reader's walk goes into it. One listed with its slash is a
        // repository of its own, which git doesn't go into: what's in it stays out.
        const files = new Set<string>();
        const folders = new Set<string>();
        for (const path of listed.stdout.toString("utf8").split("\0")) {
          if (path === "" || path.endsWith("/")) continue;
          files.add(path);
          for (let up = NodePath.posix.dirname(path); up !== "." && !folders.has(up);) {
            folders.add(up);
            up = NodePath.posix.dirname(up);
          }
        }
        if (files.size > CAPTURE_BOUNDS.entries) {
          return {
            kind: "refused",
            reason: `git keeps ${files.size} paths in ${at}, more than the ${CAPTURE_BOUNDS.entries} a capture takes`,
          } as const;
        }
        return { kind: "listed", files, folders } as const;
      }),
    (index) =>
      Effect.sync(() => {
        for (const one of [index, `${index}.lock`]) NodeFS.rmSync(one, { force: true });
      }),
  );
});

/**
 * The driver's read-backs of checkpoints, its git arguments and its results, run in the host's own repository at
 * `gitDir`, which VcsProcess's git, opening no bare repository it isn't named, can't run in. hostGit.test.ts holds
 * them to the driver's own.
 */
export const readBacks = (
  gitDir: string,
): Pick<
  VcsDriver.VcsCheckpointOps,
  "hasCheckpointRef" | "copyCheckpointRef" | "diffCheckpoints" | "deleteCheckpointRefs"
> => ({
  hasCheckpointRef: (input) =>
    made(gitDir)
      ? Effect.map(
          commitOf(
            { operation: "HostCheckpoints.hasCheckpointRef", cwd: input.cwd },
            gitDir,
            input.checkpointRef,
          ),
          (commit) => commit !== null,
        )
      : Effect.succeed(false),

  copyCheckpointRef: Effect.fn("HostCheckpoints.copyCheckpointRef")(function* (input) {
    const call = { operation: "HostCheckpoints.copyCheckpointRef", cwd: input.cwd };
    if (!made(gitDir)) return false;
    const from = yield* commitOf(call, gitDir, input.fromCheckpointRef);
    if (from === null) return false;
    const version = yield* ran(call, gitDir, ["--version"]);
    const tooOld = gitVersionVerdict(
      version.stdout.toString("utf8").trim() || version.stderr.trim(),
    ).writeTooOld;
    if (tooOld !== null) return yield* refusal(call.operation, input.cwd, tooOld);
    // An empty old value: made only where there's none, as the driver's own copy keeps an existing one.
    const copied = yield* ran(call, gitDir, [
      ...durableWrite(yield* HostProcess.Platform),
      "update-ref",
      input.toCheckpointRef,
      from,
      "",
    ]);
    if (copied.code === 0) return true;
    if ((yield* commitOf(call, gitDir, input.toCheckpointRef)) !== null) return true;
    return yield* new VcsProcessExitError({
      ...call,
      command: "git update-ref",
      exitCode: copied.code,
      detail: copied.stderr.trim() || "The checkpoint ref couldn't be copied.",
    });
  }),

  diffCheckpoints: Effect.fn("HostCheckpoints.diffCheckpoints")(function* (input) {
    const operation = "HostCheckpoints.diffCheckpoints";
    if (input.filePaths?.length === 0) return "";
    const unavailable = new VcsProcessExitError({
      operation,
      command: "git diff",
      cwd: input.cwd,
      exitCode: 1,
      detail: "Checkpoint ref is unavailable for diff operation.",
    });
    if (!made(gitDir)) return yield* unavailable;
    // No checkpoint here has a turn start, nor a HEAD to fall back to: the VM's own reflog and HEAD aren't read.
    const from = input.range?.from ?? input.fromCheckpointRef;
    const exclusions = (input.excludePaths ?? []).map((path) => `:(exclude,literal)${path}`);
    const maxBytes = input.maxOutputBytes ?? VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES;
    const diffed = yield* ran(
      { operation, cwd: input.cwd },
      gitDir,
      [
        "-c",
        "diff.relative=false",
        "-c",
        "diff.suppressBlankEmpty=false",
        "diff",
        ...(input.format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--submodule=short",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
        `${from}^{commit}`,
        `${input.range?.to ?? input.toCheckpointRef}^{commit}`,
        ...(input.filePaths
          ? ["--", ...input.filePaths.map((file) => `:(top,literal)${file}`), ...exclusions]
          : exclusions.length > 0
            ? ["--", ":(top)", ...exclusions]
            : []),
      ],
      { stdoutBytes: maxBytes },
    );
    if (diffed.code !== 0) {
      return yield* new VcsProcessExitError({
        operation,
        command: "git diff",
        cwd: input.cwd,
        exitCode: diffed.code,
        detail: diffed.stderr.trim() || unavailable.detail,
      });
    }
    // As the driver's own: numstat past the bound fails, a patch is cut at it.
    if (input.format === "numstat" && diffed.stdoutDropped > 0) {
      return yield* new VcsProcessOutputLimitError({
        operation,
        command: "git diff",
        cwd: input.cwd,
        stream: "stdout",
        maxBytes,
        observedBytes: diffed.stdout.length + diffed.stdoutDropped,
      });
    }
    return diffed.stdout.toString("utf8");
  }),

  // A ref that isn't there is deleted already, as the driver's own delete takes it; a git that couldn't run isn't.
  deleteCheckpointRefs: (input) =>
    made(gitDir)
      ? Effect.forEach(
          input.checkpointRefs,
          (ref) =>
            ran({ operation: "HostCheckpoints.deleteCheckpointRefs", cwd: input.cwd }, gitDir, [
              "update-ref",
              "-d",
              ref,
            ]),
          { discard: true },
        )
      : Effect.void,
});

const UNRESTORABLE =
  "a checkpoint of a project whose agents run in its microVM is restored in the VM, which isn't possible yet";

// The most a baseline waits for its host repository's capture turn, which a sibling worktree's capture can hold. The
// agent's turn waits that long and the baseline's 5 s, as upstream's waits, with no bound, for its folder's lock.
const BASELINE_TURN_WAIT = Duration.seconds(30);

/**
 * `capture` once it holds the capture turn of the host repository the routed `cwd` captures into, or null where `cwd` is
 * no route's, or refused (which the routed capture says), or the zone's home isn't named.
 */
const inBaselineTurn = Effect.fnUntraced(function* <A, E, R>(
  cwd: string,
  capture: Effect.Effect<A, E, R>,
) {
  const place = yield* routedProjectOf(cwd);
  const home = (yield* HostProcess.Environment).HOME;
  if (place.kind !== "routed" || home === undefined || home === "") return null;
  const gitDir = hostRepositoryPath(home, place.route.project);
  // Refused, never a timeout: the checkpoint service counts a timeout as the folder's own capture being slow.
  const busy = () =>
    refusal(
      "HostCheckpoints.baselineTurn",
      cwd,
      `the host repository's capture turn wasn't free within ${Duration.toSeconds(BASELINE_TURN_WAIT)} s: another capture of ${place.route.project} held it`,
    );
  return holdCaptureTurn(gitDir, BASELINE_TURN_WAIT, busy)(capture);
});

/**
 * `capture`, a baseline under the checkpoint service's deadline (CheckpointService.ts), once it holds the capture turn of
 * the host repository a routed `cwd` captures into, so another capture there spends none of that deadline. Elsewhere
 * `capture` as it is: where `cwd` is no route's, and where its place is refused, which the routed capture says.
 */
export const baselineTurn = Effect.fn("HostCheckpoints.baselineTurn")(function* <A, E, R>(
  cwd: string,
  capture: Effect.Effect<A, E, R>,
) {
  return yield* (yield* inBaselineTurn(cwd, capture)) ?? capture;
});

/**
 * A tracked repository's baseline, in the checkpoint service's batch for a thread's folders: where `cwd` is a routed
 * project's, `capture` once it holds the capture turn, with `budget` of its own from then, as baselineTurn gives a
 * thread's folder. Elsewhere `capture` as it is, under the batch's budget alone, as upstream runs it.
 */
export const repositoryBaselineTurn = Effect.fn("HostCheckpoints.repositoryBaselineTurn")(
  function* <A, E, R>(cwd: string, capture: Effect.Effect<A, E, R>, budget: Duration.Input) {
    return yield* (yield* inBaselineTurn(cwd, capture.pipe(Effect.timeout(budget)))) ?? capture;
  },
);

/**
 * The most a batch of repository baselines for `cwds` may take: `budget`, upstream's, but where one is a routed
 * project's, its wait for the capture turn first (repositoryBaselineTurn), which a 5 s for all would cut short.
 */
export const repositoryBaselinesBudget = Effect.fn("HostCheckpoints.repositoryBaselinesBudget")(
  function* (cwds: ReadonlyArray<string>, budget: Duration.Input) {
    for (const cwd of cwds) {
      const place = yield* routedProjectOf(cwd);
      if (place.kind === "routed")
        return Duration.sum(BASELINE_TURN_WAIT, Duration.fromInputUnsafe(budget));
    }
    return Duration.fromInputUnsafe(budget);
  },
);

/** VcsDriver's checkpoint operations, a routed project's run against the host's own repository (fork/adr/0006). */
export const routing = Effect.fn("HostCheckpoints.routing")(function* (
  checkpoints: VcsDriver.VcsCheckpointOps,
) {
  const named = (yield* HostProcess.Environment).INVAPP_VM_ROUTE?.trim();
  if (named === undefined || named === "") return checkpoints;
  const platform = yield* HostProcess.Platform;

  /** `run` in the host's own repository where `cwd` is a routed project's, `asIs` where it's no route's. */
  const routed = Effect.fn("HostCheckpoints.routed")(function* <A, E>(
    operation: string,
    cwd: string,
    run: (place: HostPlace) => Effect.Effect<A, E | VcsProcessExitError>,
    asIs: () => Effect.Effect<A, E>,
  ) {
    const place = yield* routedProjectOf(cwd);
    if (place.kind === "unrouted") return yield* asIs();
    if (place.kind === "refused") return yield* refusal(operation, cwd, place.reason);
    const home = (yield* HostProcess.Environment).HOME;
    if (home === undefined || home === "") {
      return yield* refusal(
        operation,
        cwd,
        "the zone's home, where its host repositories are, isn't named",
      );
    }
    return yield* run({
      route: place.route,
      at: place.at,
      reachable: place.reachable,
      gitDir: hostRepositoryPath(home, place.route.project),
    });
  });

  const captureCheckpoint = (input: VcsDriver.VcsCaptureCheckpointInput) =>
    routed(
      "HostCheckpoints.captureCheckpoint",
      input.cwd,
      (place) =>
        Effect.gen(function* () {
          const operation = "HostCheckpoints.captureCheckpoint";
          // A rewind's first step (CheckpointService.restore): the snapshot it puts back if the restore fails. A routed
          // project's restore is refused, so its rewind is too, here, before it has captured anything.
          if (input.checkpointRef.endsWith("/pre-rewind")) {
            return yield* refusal(operation, input.cwd, UNRESTORABLE);
          }
          // A capture is a whole worktree of the route's repository, as its listing's index (the VM's HEAD) and a diff's
          // paths are: the project's root, or a worktree git made for it, in its worktrees folder or outside the VM's
          // reach. A folder inside one, or a repository of its own (nested, or standalone), would hold another's files:
          // unsupported, so the checkpoint service records it missing, as it does a folder its repository ignores.
          const root =
            place.at === place.route.project ||
            ((NodePath.dirname(place.at) === place.route.worktrees || !place.reachable) &&
              isWorktreeOf(place.at, place.route));
          if (!root) {
            return yield* new VcsUnsupportedOperationError({
              operation,
              kind: "git",
              detail: `${input.cwd} is a folder in ${place.route.project}'s folders, not the root of the project or of one of its worktrees, which a routed checkpoint is captured from`,
            });
          }
          const format = yield* objectFormatOf(place.route.git);
          if (format === null) {
            return yield* refusal(
              operation,
              input.cwd,
              `${place.route.git}/config names an object format git can't read here`,
            );
          }
          const repository = yield* makeHostRepository(place.gitDir, format);
          if (repository.kind === "refused") {
            if ("timedOut" in repository)
              return yield* late(operation, input.cwd, repository.timedOut);
            return yield* refusal(operation, input.cwd, repository.reason);
          }
          const call = { operation, cwd: input.cwd };
          const ceiling = platform === "linux" ? yield* ListingMemory : undefined;
          const kept = yield* keptIn(call, place.gitDir, place.at, ceiling, yield* ListingBytes);
          if (kept.kind === "refused") return yield* refusal(operation, input.cwd, kept.reason);
          const previous =
            input.previousCheckpointRef === undefined
              ? null
              : yield* capturedOf(call, place.gitDir, input.previousCheckpointRef);
          const excluded = (input.excludePaths ?? []).map((path) => path.replace(/\/+$/, ""));
          const captured = yield* captureWorkTree({
            gitDir: place.gitDir,
            project: place.at,
            ref: input.checkpointRef,
            bounds: CAPTURE_BOUNDS,
            platform,
            when: Math.floor((yield* Clock.currentTimeMillis) / 1000),
            leaveOut: (path, folder) =>
              excluded.some((one) => path === one || path.startsWith(`${one}/`)) ||
              !(folder ? kept.folders : kept.files).has(path) ||
              (folder && nested(NodePath.join(place.at, path))),
          });
          if (captured.kind === "refused") {
            if ("timedOut" in captured && typeof captured.timedOut === "string")
              return yield* late(operation, input.cwd, captured.timedOut);
            return yield* refusal(operation, input.cwd, captured.reason);
          }
          if (previous === null) return null;
          // A routed checkpoint has no parent: its HEAD would be read from the VM's .git.
          const range: VcsDriver.VcsCheckpointRange = {
            from: previous.commit,
            to: captured.commit,
            fromCapturedAt: previous.capturedAt,
            startHead: "",
            endHead: "",
            unchanged: previous.tree === captured.tree,
          };
          return range;
        }),
      () => checkpoints.captureCheckpoint(input),
    );

  const ops: VcsDriver.VcsCheckpointOps = {
    ...(checkpoints.prepareCheckpoint === undefined
      ? {}
      : {
          // A routed project's checkpoints never read or write the VM's .git index.
          prepareCheckpoint: (cwd: string) =>
            Effect.flatMap(routedProjectOf(cwd), (place) =>
              place.kind === "unrouted" ? checkpoints.prepareCheckpoint!(cwd) : Effect.void,
            ),
        }),
    captureCheckpoint,
    // Each would read the project in place (its status, its HEAD): a routed checkpoint is always a capture.
    resolveCleanHead: (cwd) =>
      routed(
        "HostCheckpoints.resolveCleanHead",
        cwd,
        () => Effect.succeed(null),
        () => checkpoints.resolveCleanHead(cwd),
      ),
    copyCheckpointRefIfUnchanged: (input) =>
      routed(
        "HostCheckpoints.copyCheckpointRefIfUnchanged",
        input.cwd,
        () => Effect.succeed(false),
        () => checkpoints.copyCheckpointRefIfUnchanged(input),
      ),
    captureHeadCheckpoint: (input) =>
      routed(
        "HostCheckpoints.captureHeadCheckpoint",
        input.cwd,
        () =>
          Effect.fail(
            refusal(
              "HostCheckpoints.captureHeadCheckpoint",
              input.cwd,
              "a routed project's checkpoint is captured from its files, never from its HEAD alone",
            ),
          ),
        () => checkpoints.captureHeadCheckpoint(input),
      ),
    hasCheckpointRef: (input) =>
      routed(
        "HostCheckpoints.hasCheckpointRef",
        input.cwd,
        (place) => readBacks(place.gitDir).hasCheckpointRef(input),
        () => checkpoints.hasCheckpointRef(input),
      ),
    copyCheckpointRef: (input) =>
      routed(
        "HostCheckpoints.copyCheckpointRef",
        input.cwd,
        (place) => readBacks(place.gitDir).copyCheckpointRef(input),
        () => checkpoints.copyCheckpointRef(input),
      ),
    restoreCheckpoint: (input) =>
      routed(
        "HostCheckpoints.restoreCheckpoint",
        input.cwd,
        () => Effect.fail(refusal("HostCheckpoints.restoreCheckpoint", input.cwd, UNRESTORABLE)),
        () => checkpoints.restoreCheckpoint(input),
      ),
    diffCheckpoints: (input) =>
      routed(
        "HostCheckpoints.diffCheckpoints",
        input.cwd,
        (place) => readBacks(place.gitDir).diffCheckpoints(input),
        () => checkpoints.diffCheckpoints(input),
      ),
    // Which commits a turn made itself, and which it fetched, is told by the VM's reflogs and remote refs, which the
    // host's repository doesn't hold: none, so every changed path is the turn's own.
    listAuthoredPaths: (input) =>
      routed(
        "HostCheckpoints.listAuthoredPaths",
        input.cwd,
        () => Effect.succeed(null),
        () => checkpoints.listAuthoredPaths(input),
      ),
    deleteCheckpointRefs: (input) =>
      routed(
        "HostCheckpoints.deleteCheckpointRefs",
        input.cwd,
        (place) => readBacks(place.gitDir).deleteCheckpointRefs(input),
        () => checkpoints.deleteCheckpointRefs(input),
      ),
  };
  return ops;
});
