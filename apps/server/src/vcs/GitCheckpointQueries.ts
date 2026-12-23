import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as VcsDriver from "./VcsDriver.ts";

export const HEAD_MOVES_SCAN_LIMIT = 512;

// Reflog subjects that only point a ref at an existing commit. Anything else counts as creating
// one, so an unknown subject keeps its commit attributed.
const REF_MOVE_REFLOG_SUBJECT =
  /^(?:$|(?:checkout|reset|branch|clone|fetch)\b|[^:]*\((?:start|finish|abort|reset)\): |(?:merge|pull|rebase|cherry-pick)\b[^()]*: fast-forward$)/i;

function parseCheckpointReflogEntry(line: string) {
  const [commit = "", selector = "", ...subject] = line.split(" ");
  return {
    commit,
    fetched: selector.startsWith("refs/remotes/"),
    subject: subject.join(" "),
  };
}

function isLocalReflogCreation(entry: ReturnType<typeof parseCheckpointReflogEntry>) {
  return !entry.fetched && !REF_MOVE_REFLOG_SUBJECT.test(entry.subject);
}

// Parses "git version 2.34.1" or "git version 2.45.1.windows.1".
const gitSupportsRemergeDiff = (versionOutput: string): boolean => {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 36);
};

export function makeGitCheckpointQueries(execute: VcsDriver.VcsDriver["Service"]["execute"]) {
  // --diff-merges=remerge needs Git 2.36.
  let remergeDiffSupported: boolean | undefined;
  const supportsRemergeDiff = Effect.fn("GitVcsDriver.supportsRemergeDiff")(function* (
    cwd: string,
  ) {
    if (remergeDiffSupported === undefined) {
      const version = yield* execute({
        operation: "GitVcsDriver.version",
        cwd,
        args: ["version"],
      }).pipe(Effect.option);
      if (Option.isNone(version)) return false;
      remergeDiffSupported = gitSupportsRemergeDiff(version.value.stdout);
    }
    return remergeDiffSupported;
  });

  // A checkpoint taken after a branch switch has a second parent: the checkpoint before it with
  // the switch applied, which is where that turn started. Other ranges start at `from` itself.
  const resolveTurnStart = (input: VcsDriver.VcsListAuthoredPathsInput) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveTurnStart",
      cwd: input.cwd,
      args: [
        "-c",
        "log.showSignature=false",
        "log",
        "--no-walk=unsorted",
        "--format=%H %P",
        `${input.fromCheckpointRef}^{commit}`,
        `${input.toCheckpointRef}^2`,
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result): string => {
        const [fromLine = "", startLine = ""] = result.stdout.trimEnd().split("\n");
        const [start = "", , startedFrom] = startLine.split(" ");
        return result.exitCode === 0 && startedFrom === fromLine.split(" ")[0]
          ? start
          : input.fromCheckpointRef;
      }),
    );

  const listAuthoredPaths: VcsDriver.VcsCheckpointOps["listAuthoredPaths"] = Effect.fn(
    "GitVcsDriver.checkpoints.listAuthoredPaths",
  )(function* (input) {
    const operation = "GitVcsDriver.checkpoints.listAuthoredPaths";
    let range;
    if (input.range === undefined) {
      const turnStart = yield* resolveTurnStart(input);
      const heads = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          "log",
          "--no-walk=unsorted",
          "--format=%ct %P",
          `${turnStart}^{commit}`,
          `${input.toCheckpointRef}^{commit}`,
        ],
      });
      const [fromLine = "", toLine = ""] = heads.stdout.trimEnd().split("\n");
      const [capturedAt = "", startHead = ""] = fromLine.split(" ");
      const [, endHead = ""] = toLine.split(" ");
      range = { turnStart, to: input.toCheckpointRef, capturedAt, startHead, endHead };
    } else {
      range = {
        turnStart: input.range.from,
        to: input.range.to,
        capturedAt: input.range.fromCapturedAt,
        startHead: input.range.startHead,
        endHead: input.range.endHead,
      };
    }
    const { turnStart, to, capturedAt, startHead, endHead } = range;
    if (startHead === "" || endHead === "" || startHead === endHead) {
      return null;
    }

    const listLines = (args: ReadonlyArray<string>, stdin?: string, timeoutMs?: number) =>
      execute({
        operation,
        cwd: input.cwd,
        // log.showSignature prints verification text into the output.
        args: ["-c", "log.showSignature=false", ...args],
        ...(stdin === undefined ? {} : { stdin }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        outputMode: "error",
      }).pipe(Effect.map((result) => result.stdout.split("\n").filter((line) => line !== "")));
    const listPaths = (args: ReadonlyArray<string>, stdin?: string) =>
      execute({
        operation,
        cwd: input.cwd,
        args: [
          "-c",
          "diff.relative=false",
          // log.showSignature prints verification text into the path list.
          "-c",
          "log.showSignature=false",
          ...args,
          "--name-only",
          "-z",
          "--no-renames",
          "--ignore-submodules=none",
          "--no-ext-diff",
        ],
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        outputMode: "error",
      }).pipe(Effect.map((result) => result.stdout.split("\0")));

    // Refs under `namespace` that contain any of `commits`. Only the oldest commits of the set
    // are passed on, since a ref containing a descendant also contains its ancestors.
    const listRefsContaining = Effect.fn("GitVcsDriver.checkpoints.listRefsContaining")(function* (
      commits: ReadonlySet<string>,
      namespace: "refs/remotes" | "refs/heads",
    ) {
      const roots = (yield* listLines(
        ["rev-list", "--no-walk=unsorted", "--parents", "--stdin"],
        `${[...commits].join("\n")}\n`,
      )).flatMap((line) => {
        const [commit = "", ...parents] = line.split(" ");
        return parents.some((parent) => commits.has(parent)) ? [] : [commit];
      });
      const outputs = yield* Effect.forEach(Arr.chunksOf(roots, 256), (chunk) =>
        execute({
          operation,
          cwd: input.cwd,
          args: [
            "for-each-ref",
            "--format=%(refname)",
            ...chunk.flatMap((commit) => ["--contains", commit]),
            namespace,
          ],
          maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }),
      );
      // A ref name that is not UTF-8 would not survive the round trip, so Git lists them.
      if (outputs.some((output) => output.stdoutInvalidUtf8)) {
        return {
          revisionArgs: [namespace === "refs/heads" ? "--branches" : "--remotes"],
          refs: [],
        };
      }
      const refs = outputs.flatMap((output) => output.stdout.split("\n"));
      return { revisionArgs: [], refs: [...new Set(refs.filter((ref) => ref !== ""))] };
    });
    // With --walk-reflogs, --max-age compares each entry's own time; --since would guess at a
    // date and reads a timestamp before 1973 as now. Walking many reflogs at once slows down
    // quadratically with the refs passed: --all took 40 s in a repository with 29k refs.
    const walkReflogs = Effect.fn("GitVcsDriver.checkpoints.walkReflogs")(function* (
      revisionArgs: ReadonlyArray<string>,
      refs: ReadonlyArray<string>,
    ) {
      const lines = yield* listLines(
        [
          "log",
          "--walk-reflogs",
          ...revisionArgs,
          `--max-age=${capturedAt}`,
          "--format=%H %gD %gs",
          // A listed ref may be pruned before this walk reads it.
          "--ignore-missing",
          "--stdin",
        ],
        `${refs.join("\n")}\n`,
      );
      return lines.map(parseCheckpointReflogEntry);
    });

    // A commit is an import when a fetch delivered it since the previous checkpoint and no
    // reflog shows this repository creating it. Only refs containing a turn commit are read;
    // a remote-tracking ref force-moved off one after the fetch is missed, which keeps that
    // commit attributed to the turn.
    const listImportedCommits = Effect.fn("GitVcsDriver.checkpoints.listImportedCommits")(
      function* (candidates: ReadonlySet<string>) {
        const remote = yield* listRefsContaining(candidates, "refs/remotes");
        if (remote.revisionArgs.length === 0 && remote.refs.length === 0) {
          return new Set<string>();
        }
        // A push records commits this repository already had.
        const fetchedTips = new Set(
          (yield* walkReflogs(remote.revisionArgs, remote.refs))
            .filter((entry) => entry.fetched && entry.subject !== "update by push")
            .map((entry) => entry.commit),
        );
        if (fetchedTips.size === 0) return fetchedTips;
        const fetched = new Set(
          (yield* listLines(
            ["rev-list", `--max-age=${capturedAt}`, "--stdin"],
            `${[...fetchedTips, `^${startHead}`].join("\n")}\n`,
          )).filter((commit) => candidates.has(commit)),
        );
        if (fetched.size === 0) return fetched;
        // Fetching another branch can deliver a commit that was made here and pushed. Every
        // worktree's HEAD reflog is read, since a detached HEAD may have moved off the commit
        // it made; --all with refs/* excluded yields exactly those HEADs.
        const local = yield* listRefsContaining(fetched, "refs/heads");
        const createdHere = new Set(
          (yield* walkReflogs(["--exclude=refs/*", "--all", ...local.revisionArgs], local.refs))
            .filter(isLocalReflogCreation)
            .map((entry) => entry.commit),
        );
        return new Set([...fetched].filter((commit) => !createdHere.has(commit)));
      },
    );

    // Remerge diffs retain merge conflict fixes while excluding clean upstream changes.
    // Older Git gets dense combined diffs, which miss a conflict resolved to one side's
    // version, so it also keeps every path more than one parent changed since the merge base.
    const remerge = yield* supportsRemergeDiff(input.cwd);
    const listMergeSharedPaths = (args: ReadonlyArray<string>, stdin?: string) =>
      listLines(["rev-list", "--merges", "--parents", ...args], stdin).pipe(
        Effect.flatMap((merges) =>
          Effect.forEach(
            merges,
            Effect.fnUntraced(function* (merge) {
              const parents = merge.split(" ").slice(1);
              const [base] = yield* listLines(["merge-base", "--octopus", ...parents]).pipe(
                // Unrelated histories have no merge base; the combined diff still applies.
                Effect.orElseSucceed((): ReadonlyArray<string> => []),
              );
              if (base === undefined) return [];
              const changed = yield* Effect.forEach(
                parents,
                (parent) => listPaths(["diff", base, parent]),
                { concurrency: "unbounded" },
              );
              const counts = new Map<string, number>();
              for (const path of changed.flatMap((paths) => [...new Set(paths)])) {
                if (path === "") continue;
                counts.set(path, (counts.get(path) ?? 0) + 1);
              }
              return [...counts].flatMap(([path, count]) => (count > 1 ? [path] : []));
            }),
            { concurrency: 4 },
          ),
        ),
        Effect.map((lists) => lists.flat()),
      );
    const listCommitPaths = (args: ReadonlyArray<string>, stdin?: string) =>
      remerge
        ? listPaths(["log", ...args, "--format=", "--diff-merges=remerge"], stdin)
        : Effect.all(
            [
              listPaths(["log", ...args, "--format=", "--cc"], stdin),
              listMergeSharedPaths(args, stdin),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.map((lists) => lists.flat()));
    const [recentCommits, ...pathLists] = yield* Effect.all(
      [
        listLines(["rev-list", `--max-age=${capturedAt}`, `${startHead}..${endHead}`]),
        listPaths(["diff", startHead, `${turnStart}^{commit}`]),
        listPaths(["diff", endHead, `${to}^{commit}`]),
        listCommitPaths([`${endHead}..${startHead}`]),
      ],
      { concurrency: "unbounded" },
    );
    // Local creation evidence already overrides fetched history in the full scan.
    const unprovenCommits = new Set(recentCommits);
    if (recentCommits.length > 0 && recentCommits.length <= HEAD_MOVES_SCAN_LIMIT) {
      yield* listLines(
        [
          "log",
          "--walk-reflogs",
          `--max-count=${HEAD_MOVES_SCAN_LIMIT}`,
          "HEAD",
          `--since=@${capturedAt}`,
          "--format=%H %gD %gs",
        ],
        undefined,
        1_000,
      ).pipe(
        Effect.map((lines) => {
          for (const line of lines) {
            const entry = parseCheckpointReflogEntry(line);
            if (isLocalReflogCreation(entry)) unprovenCommits.delete(entry.commit);
          }
        }),
        Effect.catch((error) =>
          Effect.logDebug("local authorship probe failed; using full reflogs", {
            operation,
            errorTag: error._tag,
          }),
        ),
      );
    }
    // Without readable reflogs every recent commit stays attributed, as before.
    const importedCommits =
      unprovenCommits.size === 0
        ? new Set<string>()
        : yield* listImportedCommits(unprovenCommits).pipe(
            Effect.orElseSucceed(() => new Set<string>()),
          );
    const ownCommits = recentCommits.filter((commit) => !importedCommits.has(commit));
    const ownCommitPaths =
      ownCommits.length === 0
        ? []
        : yield* listCommitPaths(["--no-walk=unsorted", "--stdin"], `${ownCommits.join("\n")}\n`);
    return new Set([...pathLists.flat(), ...ownCommitPaths].filter((path) => path.length > 0));
  });

  return { resolveTurnStart, listAuthoredPaths };
}
