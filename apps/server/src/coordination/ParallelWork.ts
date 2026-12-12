// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest for stable keys and command ids.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  isActionableParallelWork,
  type ParallelWorkSide,
  type ParallelWorkSnapshot,
  type ParallelWorkThread,
  type ParallelWorkWarning,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  authoredChanges,
  type ChangedPath,
  classifyPaths,
  highestLevel,
  parseMergeTreeConflicts,
  parseRawChanges,
  parseZeroContextDiff,
  warningFingerprint,
} from "./parallelWorkAnalysis.ts";

/** A checkout's own work, as its threads' checkpoints recorded it. */
interface Checkout {
  readonly toplevel: string;
  readonly commonDir: string;
  readonly branch: string | null;
  readonly threads: Map<ThreadId, ParallelWorkThread>;
  readonly authored: Set<string>;
  latestRef: string | null;
  latestAt: number;
}

interface RepositoryProbe {
  readonly toplevel: string;
  readonly commonDir: string;
  readonly prefix: string;
}

const GIT_TIMEOUT_MS = 15_000;
const MAX_SHARED_PATHS = 200;
const SETTLE_DEBOUNCE = Duration.seconds(3);

export type GitRunner = (
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<{ readonly exitCode: number; readonly stdout: string } | null>;

/**
 * Classifies the files both checkouts' threads wrote, comparing two checkpoint snapshots from
 * their merge base. Null when either snapshot is gone or the histories share no base.
 */
export const compareCheckouts = Effect.fn("ParallelWork.compareCheckouts")(function* (
  git: GitRunner,
  input: {
    readonly cwd: string;
    readonly left: { readonly ref: string; readonly authored: ReadonlySet<string> };
    readonly right: { readonly ref: string; readonly authored: ReadonlySet<string> };
  },
) {
  const { cwd } = input;
  const resolve = (ref: string) =>
    git("resolve", cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
      Effect.map((result) =>
        result === null || result.exitCode !== 0 ? null : result.stdout.trim() || null,
      ),
    );
  const leftCommit = yield* resolve(input.left.ref);
  const rightCommit = yield* resolve(input.right.ref);
  // A pruned checkpoint ref is stale evidence: say nothing rather than guess.
  if (leftCommit === null || rightCommit === null || leftCommit === rightCommit) return null;
  const baseResult = yield* git("mergeBase", cwd, ["merge-base", leftCommit, rightCommit]);
  const base = baseResult?.exitCode === 0 ? baseResult.stdout.trim() : "";
  if (base === "") return null;
  const changed = (commit: string) =>
    git("nameStatus", cwd, ["diff", "--raw", "--no-abbrev", "-z", "-M", base, commit]).pipe(
      Effect.map((result) => (result?.exitCode === 0 ? parseRawChanges(result.stdout) : null)),
    );
  const leftChanges = yield* changed(leftCommit);
  const rightChanges = yield* changed(rightCommit);
  if (leftChanges === null || rightChanges === null) return null;
  const leftOwn = authoredChanges(leftChanges, input.left.authored);
  const rightOwn = authoredChanges(rightChanges, input.right.authored);
  const shared = [...leftOwn.keys()]
    .filter((path) => {
      const left = leftOwn.get(path)!;
      const right = rightOwn.get(path);
      return right !== undefined && (left.path !== right.path || left.result !== right.result);
    })
    .toSorted()
    .slice(0, MAX_SHARED_PATHS);
  if (shared.length === 0) return null;
  // Both names of a rename, so Git pairs them instead of reporting a deletion.
  const pathspec = (own: ReadonlyMap<string, ChangedPath>) => [
    ...new Set(
      shared.flatMap((path) => {
        const change = own.get(path)!;
        return change.previousPath === undefined
          ? [change.path]
          : [change.previousPath, change.path];
      }),
    ),
  ];
  const edits = (commit: string, own: ReadonlyMap<string, ChangedPath>) =>
    git("hunks", cwd, [
      "--literal-pathspecs",
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "-M",
      base,
      commit,
      "--",
      ...pathspec(own),
    ]).pipe(
      Effect.map((result) =>
        result?.exitCode === 0 ? parseZeroContextDiff(result.stdout) : new Map(),
      ),
    );
  const leftEdits = yield* edits(leftCommit, leftOwn);
  const rightEdits = yield* edits(rightCommit, rightOwn);
  // Writes the merged tree's objects but no ref or file; Git before 2.38 rejects the flag.
  const merged = yield* git("mergeTree", cwd, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    leftCommit,
    rightCommit,
  ]);
  const conflicted =
    merged === null ? new Set<string>() : parseMergeTreeConflicts(merged.stdout, merged.exitCode);
  return classifyPaths({ shared, leftEdits, rightEdits, conflicted });
});

export class ParallelWork extends Context.Service<
  ParallelWork,
  {
    /** The current warnings, then each change. */
    readonly changes: Stream.Stream<ParallelWorkSnapshot>;
    /** Compares every active checkout again. Calls queue; each reads fresh state. */
    readonly refresh: Effect.Effect<void>;
  }
>()("t3/coordination/ParallelWork") {}

const digest = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 24);

const isWorking = (
  thread: Pick<OrchestrationV2ThreadShell, "deletedAt" | "archivedAt" | "settledAt">,
) => thread.deletedAt === null && thread.archivedAt === null && thread.settledAt === null;

export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const vcs = yield* VcsProcess.VcsProcess;
  const state = yield* SubscriptionRef.make<ParallelWorkSnapshot>({ warnings: [] });
  const lock = yield* Semaphore.make(1);
  /** What each pair's agents were last told, so a repeat is not sent again. */
  const told = new Map<string, string>();

  const git: GitRunner = (operation, cwd, args) =>
    vcs
      .run({
        operation: `ParallelWork.${operation}`,
        command: "git",
        cwd,
        args: ["-c", "core.quotePath=false", ...args],
        allowNonZeroExit: true,
        timeoutMs: GIT_TIMEOUT_MS,
      })
      .pipe(
        Effect.option,
        Effect.map((result) => (result._tag === "Some" ? result.value : null)),
      );

  const probe = Effect.fn("ParallelWork.probe")(function* (cwd: string) {
    const result = yield* git("probe", cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
      "--show-prefix",
    ]);
    if (result === null || result.exitCode !== 0) return null;
    const [toplevel, commonDir, prefix = ""] = result.stdout.split("\n");
    if (!toplevel || !commonDir) return null;
    return { toplevel, commonDir, prefix } satisfies RepositoryProbe;
  });

  /** Groups the working threads' ready checkpoints by checkout; a missing checkout drops out. */
  const collectCheckouts = Effect.fn("ParallelWork.collectCheckouts")(function* () {
    const snapshot = yield* threads
      .getShellSnapshot({ location: "active", unsettledOnly: true })
      .pipe(Effect.orElseSucceed(() => ({ threads: [] as const, archivedThreads: [] as const })));
    const projectList = yield* projects.snapshot.pipe(
      Effect.map((value) => value.projects),
      Effect.orElseSucceed(() => []),
    );
    const projectIds = new Set(projectList.map((project) => project.id));
    const probes = new Map<string, RepositoryProbe | null>();
    const probeCached = (cwd: string) =>
      probes.has(cwd)
        ? Effect.succeed(probes.get(cwd) ?? null)
        : probe(cwd).pipe(Effect.tap((value) => Effect.sync(() => probes.set(cwd, value))));
    const checkouts = new Map<string, Checkout>();
    for (const thread of snapshot.threads) {
      if (!isWorking(thread) || !projectIds.has(thread.projectId)) continue;
      const records = yield* threads
        .getThreadRecords(thread.id, ["checkpoints", "checkpointScopes"])
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null) continue;
      const scopeCwd = new Map(records.checkpointScopes.map((scope) => [scope.id, scope.cwd]));
      for (const checkpoint of records.checkpoints) {
        if (checkpoint.status !== "ready" || checkpoint.conversationOnly === true) continue;
        const cwd = scopeCwd.get(checkpoint.scopeId);
        if (cwd === undefined) continue;
        const repository = yield* probeCached(cwd);
        if (repository === null) continue;
        let checkout = checkouts.get(repository.toplevel);
        if (checkout === undefined) {
          checkout = {
            toplevel: repository.toplevel,
            commonDir: repository.commonDir,
            branch: thread.branch,
            threads: new Map(),
            authored: new Set(),
            latestRef: null,
            latestAt: Number.NEGATIVE_INFINITY,
          };
          checkouts.set(repository.toplevel, checkout);
        }
        checkout.threads.set(thread.id, {
          threadId: thread.id,
          projectId: thread.projectId,
          title: thread.title,
        });
        for (const file of checkpoint.files)
          checkout.authored.add(`${repository.prefix}${file.path}`);
        const capturedAt = DateTime.toEpochMillis(checkpoint.capturedAt);
        if (capturedAt >= checkout.latestAt) {
          checkout.latestAt = capturedAt;
          checkout.latestRef = checkpoint.ref;
        }
      }
    }
    return [...checkouts.values()].filter(
      (checkout) => checkout.authored.size > 0 && checkout.latestRef !== null,
    );
  });

  const side = (checkout: Checkout): ParallelWorkSide => ({
    checkoutPath: TrimmedNonEmptyString.make(checkout.toplevel),
    branch: checkout.branch,
    threads: [...checkout.threads.values()],
  });

  const notify = Effect.fn("ParallelWork.notify")(function* (warning: ParallelWorkWarning) {
    const fingerprint = warningFingerprint(warning);
    if (told.get(warning.key) === fingerprint) return;
    told.set(warning.key, fingerprint);
    const shown = warning.paths.filter((path) => path.level !== "shared_path").slice(0, 20);
    for (const [own, other] of [
      [warning.sides[0], warning.sides[1]],
      [warning.sides[1], warning.sides[0]],
    ] as const) {
      const names = other.threads
        .map((thread) => `'${thread.title}' (${thread.threadId})`)
        .join(", ");
      const summary =
        warning.level === "conflict"
          ? `Your changes conflict with work in another checkout`
          : `Your edits overlap work in another checkout`;
      const detail = [
        `${names} ${other.threads.length === 1 ? "is" : "are"} changing the same lines in ${other.checkoutPath}${other.branch === null ? "" : ` (branch ${other.branch})`}.`,
        warning.level === "conflict"
          ? "Git reports these files would conflict when both are merged:"
          : "These files have edits on the same or neighbouring lines:",
        ...shown.map((path) => `- ${path.path}${path.level === "conflict" ? " (conflict)" : ""}`),
        "Do not edit the other checkout. Keep your change to these files minimal, or tell the user so they can decide which thread goes first.",
      ].join("\n");
      for (const thread of own.threads) {
        yield* threads
          .dispatch({
            type: "thread.notification.record",
            commandId: CommandId.make(
              `parallel-work:${digest(`${thread.threadId}\n${fingerprint}\n${warning.key}`)}`,
            ),
            threadId: thread.threadId,
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: TrimmedNonEmptyString.make(summary),
              detail,
            },
          })
          .pipe(Effect.ignore);
      }
    }
  });

  const refresh = lock
    .withPermits(1)(
      Effect.gen(function* () {
        const checkouts = yield* collectCheckouts();
        const previous = new Map(
          (yield* SubscriptionRef.get(state)).warnings.map((warning) => [warning.key, warning]),
        );
        const now = DateTime.formatIso(yield* DateTime.now);
        const warnings: ParallelWorkWarning[] = [];
        const byRepository = Map.groupBy(checkouts, (checkout) => checkout.commonDir);
        for (const [commonDir, group] of byRepository) {
          // Each pair shares the same refs and often the same merge base. Reuse those reads
          // only within this refresh and Git repository, never across checkpoint updates.
          const reads = new Map<string, { exitCode: number; stdout: string } | null>();
          const readOnce: GitRunner = (operation, cwd, args) => {
            if (operation !== "resolve" && operation !== "nameStatus")
              return git(operation, cwd, args);
            const key = args.join("\0");
            if (reads.has(key)) return Effect.succeed(reads.get(key) ?? null);
            return git(operation, cwd, args).pipe(
              Effect.tap((value) => Effect.sync(() => reads.set(key, value))),
            );
          };
          const ordered = group.toSorted((a, b) => a.toplevel.localeCompare(b.toplevel));
          for (let i = 0; i < ordered.length; i += 1) {
            for (let j = i + 1; j < ordered.length; j += 1) {
              const left = ordered[i]!;
              const right = ordered[j]!;
              const paths = yield* compareCheckouts(readOnce, {
                cwd: left.toplevel,
                left: { ref: left.latestRef!, authored: left.authored },
                right: { ref: right.latestRef!, authored: right.authored },
              });
              if (paths === null || paths.length === 0) continue;
              const key = TrimmedNonEmptyString.make(
                `pw:${digest(`${commonDir}\n${left.toplevel}\n${right.toplevel}`)}`,
              );
              const level = highestLevel(paths);
              const earlier = previous.get(key);
              const unchanged =
                earlier !== undefined &&
                warningFingerprint(earlier) === warningFingerprint({ level, paths });
              warnings.push({
                key,
                level,
                repositoryLabel:
                  commonDir
                    .replace(/\/\.git\/?$/, "")
                    .split("/")
                    .at(-1) ?? commonDir,
                sides: [side(left), side(right)],
                paths,
                detectedAt: unchanged ? earlier.detectedAt : now,
              });
            }
          }
        }
        const current = new Set(warnings.map((warning) => warning.key));
        for (const key of told.keys()) if (!current.has(key)) told.delete(key);
        for (const warning of warnings) {
          if (isActionableParallelWork(warning)) yield* notify(warning);
          else told.delete(warning.key);
        }
        yield* SubscriptionRef.set(state, { warnings });
      }),
    )
    .pipe(
      Effect.catchCause((cause) => Effect.logWarning("parallel work refresh failed", { cause })),
      Effect.withSpan("ParallelWork.refresh"),
    );

  return ParallelWork.of({ changes: SubscriptionRef.changes(state), refresh });
});

/** Compares checkouts when a run settles, the moment its checkpoint holds the turn's files. */
export const layer = Layer.effect(
  ParallelWork,
  Effect.gen(function* () {
    const service = yield* make;
    const hub = yield* MilestoneHub.MilestoneHub;
    const settled = yield* hub.subscribe({
      types: ["thread.run_settled"],
      includeSubagentChildren: true,
    });
    yield* settled.pipe(
      Stream.debounce(SETTLE_DEBOUNCE),
      Stream.runForEach(() => service.refresh),
      Effect.forkScoped,
    );
    yield* service.refresh.pipe(Effect.delay(Duration.seconds(10)), Effect.forkScoped);
    return service;
  }),
);
