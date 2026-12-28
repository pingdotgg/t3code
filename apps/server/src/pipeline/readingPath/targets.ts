import {
  GitHubReadingRepo,
  ReadingPathInvalid,
  type ReadingTarget,
  type ReadingTargetChoice,
  type ReadingTargetsQuery,
} from "@t3tools/contracts/pipelineReadingPath";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import { digest, readingPathBuilder } from "./diffBuilder.ts";
import { GitObject, type Checkout, makeGitSource, ReadingPathSourceError } from "./gitSource.ts";

const isGitHubRepo = Schema.is(GitHubReadingRepo);
const snapshotSha = (base: string, head: string, worktree: AwaitedWorktree = null) =>
  digest(
    readingPathBuilder +
      JSON.stringify([
        base,
        head,
        worktree
          ?.toSorted((a, b) => a.path.localeCompare(b.path))
          .map((file) => [
            file.path,
            file.oldPath,
            file.baseMode,
            file.headMode,
            file.baseOid,
            file.head?.fingerprint,
          ]),
      ]),
  );
const PullMetadata = Schema.Struct({
  title: Schema.String,
  baseRefName: Schema.String,
  baseRefOid: GitObject,
  headRefName: Schema.String,
  headRefOid: GitObject,
});
const PullMergeBase = Schema.Struct({ merge_base_commit: Schema.Struct({ sha: GitObject }) });
type Repositories = readonly { readonly name: string; readonly cwd: string }[];
interface Observation {
  readonly target: ReadingTarget;
  readonly key: string;
  readonly title: string;
  readonly checkout: Checkout | null;
  readonly headSha: string;
  readonly headRef: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly sha: string;
  readonly needsMergeBase: boolean;
  readonly worktree: AwaitedWorktree;
}
type AwaitedWorktree = Effect.Success<
  ReturnType<Effect.Success<typeof makeGitSource>["working"]>
> | null;

export const makeTargets = Effect.gen(function* () {
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* Projects.ProjectStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const vcs = yield* VcsProcess.VcsProcess;
  const source = yield* makeGitSource;

  const roots = Effect.fn("ReadingPath.projectRoots")(function* (projectId: ProjectId) {
    const project = yield* projects
      .get(projectId)
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    if (Option.isNone(project)) return yield* new ReadingPathInvalid({ code: "project" });
    const row = project.value;
    const folders = [
      { path: row.workspaceRoot, name: path.basename(row.workspaceRoot) },
      ...(yield* projectFolders(row).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      )),
    ];
    const found = yield* Effect.forEach(
      folders,
      (folder) =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(path.join(folder.path, ".git")))) return null;
          return { name: folder.name, cwd: yield* fs.realPath(folder.path) };
        }),
      { concurrency: 4 },
    ).pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    return [
      ...new Map(found.flatMap((root) => (root ? ([[root.cwd, root]] as const) : []))).values(),
    ];
  });

  const worktrees = Effect.fn("ReadingPath.worktrees")(function* (
    roots: Repositories,
    include?: (cwd: string) => boolean,
  ) {
    const grouped = yield* Effect.forEach(
      roots,
      (root) =>
        gitDriver.listWorktreePaths(root.cwd, include).pipe(
          Effect.map((paths) => paths.map((cwd) => ({ name: root.name, cwd }))),
          Effect.mapError((cause) => new ReadingPathSourceError({ code: "git", cause })),
        ),
      { concurrency: 4 },
    );
    return [...new Map([...roots, ...grouped.flat()].map((root) => [root.cwd, root])).values()];
  });

  const mounted = Effect.fn("DiffWorkbench.mounted")(function* (input: {
    projectId: ProjectId;
    threadId?: string;
  }) {
    const known = yield* roots(input.projectId);
    if (!input.threadId) return known;
    const [thread] = yield* sql<{ cwd: string | null }>`
      SELECT json_extract(payload_json, '$.worktreePath') AS cwd
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${input.threadId} AND project_id = ${input.projectId} AND deleted_at IS NULL
    `;
    const cwd = thread?.cwd;
    if (!cwd) return known;
    const active = (yield* worktrees(known, (root) => isWithinRoot(path, root, cwd))).filter(
      (root) => isWithinRoot(path, root.cwd, cwd),
    );
    return [...active, ...known.filter((root) => !active.some((item) => item.name === root.name))];
  });

  const list = Effect.fn("ReadingPath.targets")(function* (input: typeof ReadingTargetsQuery.Type) {
    if (!input.projectId) return [];
    const { projectId, threadId } = input;
    const mounted = yield* roots(projectId);
    const [checkouts, linked, active] = yield* Effect.all(
      [
        worktrees(mounted),
        sql<{ repository: string; number: number; title: string | null }>`
        WITH threads AS (
          SELECT payload_json FROM orchestration_v2_projection_threads
          WHERE project_id = ${projectId} AND deleted_at IS NULL AND archived_at IS NULL
        ), linked AS (
          SELECT value AS entry FROM threads, json_each(payload_json, '$.pullRequests')
          WHERE json_extract(value, '$.source') IS NOT 'stack-dismissed'
          UNION ALL SELECT json_extract(payload_json, '$.linkedPullRequest') FROM threads
          UNION ALL SELECT json_extract(payload_json, '$.branchPullRequest') FROM threads
        )
        SELECT json_extract(entry, '$.repository') AS repository,
               json_extract(entry, '$.number') AS number,
               max(json_extract(entry, '$.snapshot.title')) AS title
        FROM linked
        WHERE lower(json_extract(entry, '$.host')) = 'github.com'
          OR (json_extract(entry, '$.host') IS NULL AND lower(json_extract(entry, '$.url')) LIKE 'https://github.com/%')
        GROUP BY repository, number ORDER BY number DESC
      `,
        threadId === undefined
          ? Effect.succeed([])
          : sql<{ cwd: string | null }>`
        SELECT json_extract(payload_json, '$.worktreePath') AS cwd
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND project_id = ${projectId} AND deleted_at IS NULL
      `,
      ],
      { concurrency: 3 },
    );
    const locations = yield* Effect.forEach(
      checkouts,
      ({ cwd, name }) =>
        gitDriver.readCurrentBranch(cwd).pipe(
          Effect.map((branch) => ({
            target: { kind: "local", projectId, repoPath: cwd } as const,
            title: mounted.some((root) => root.cwd === cwd)
              ? name
              : name + " · " + path.basename(cwd),
            ...(branch === null ? {} : { branch }),
          })),
          Effect.mapError((cause) => new ReadingPathSourceError({ code: "git", cause })),
        ),
      { concurrency: 4 },
    );
    const current = active[0]?.cwd;
    const priority = (cwd: string) => (current && isWithinRoot(path, cwd, current) ? 0 : 1);
    return [
      ...locations.sort((a, b) => priority(a.target.repoPath) - priority(b.target.repoPath)),
      ...linked.flatMap(({ repository, number, title }) =>
        isGitHubRepo(repository) && Number.isSafeInteger(number) && number > 0
          ? [
              {
                target: {
                  kind: "pr",
                  projectId,
                  repoSlug: repository.toLowerCase(),
                  pullNumber: number,
                },
                title: title
                  ? repository + "#" + number + " · " + title
                  : repository + "#" + number,
              } satisfies ReadingTargetChoice,
            ]
          : [],
      ),
    ];
  });

  const local = Effect.fn("ReadingPath.localTarget")(function* (
    target: Extract<ReadingTarget, { kind: "local" }>,
  ): Effect.fn.Return<
    Observation,
    | ReadingPathInvalid
    | ReadingPathSourceError
    | import("@t3tools/contracts/pipelineReadingPath").ReadingPathConflict
  > {
    if (!path.isAbsolute(target.repoPath))
      return yield* new ReadingPathInvalid({ code: "repository" });
    const real = yield* fs
      .realPath(target.repoPath)
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    const known = yield* roots(target.projectId);
    const root =
      known.find(({ cwd }) => cwd === real) ??
      (yield* worktrees(known, (cwd) => cwd === real || cwd === target.repoPath)).find(
        ({ cwd }) => cwd === real,
      );
    if (!root) return yield* new ReadingPathInvalid({ code: "repository" });
    const checkout = { cwd: real };
    const requestedHead = target.headRef ?? "WORKTREE";
    const isWorking = requestedHead === "WORKTREE";
    const headRef = isWorking ? "HEAD" : requestedHead;
    const resolved = yield* source.commit(checkout, headRef);
    if (!resolved && headRef !== "HEAD")
      return yield* new ReadingPathInvalid({ code: "reference" });
    const branch =
      headRef === "HEAD"
        ? yield* gitDriver
            .readCurrentBranch(real)
            .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "git", cause })))
        : null;
    const base = yield* source.defaultBase(checkout, resolved ?? "", target.baseRef);
    const worktree = isWorking ? yield* source.working(checkout, base.sha) : null;
    const headSha = resolved ?? base.sha;
    const trackedHead = branch === null ? requestedHead : branch + "@" + requestedHead;
    const repoName = root.name + "@" + digest(real).slice(0, 12);
    return {
      target: { ...target, repoPath: real },
      checkout,
      key: "branch:" + repoName + ":" + base.ref + ".." + trackedHead,
      title: root.name + " · " + (branch ?? requestedHead),
      headRef: trackedHead,
      headSha,
      baseRef: base.ref,
      baseSha: base.sha,
      sha: snapshotSha(base.sha, headSha, worktree),
      needsMergeBase: false,
      worktree,
    };
  });

  const gh = Effect.fn("ReadingPath.github")(function* (cwd: string, args: readonly string[]) {
    const result = yield* vcs
      .run({
        operation: "ReadingPath.github",
        command: "gh",
        cwd,
        args,
        timeoutMs: 12_000,
        maxOutputBytes: 256_000,
        env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat" },
      })
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "github", cause })));
    if (result.stdoutTruncated)
      return yield* new ReadingPathSourceError({ code: "limit", cause: "GitHub metadata" });
    return result.stdout;
  });
  const decodePull = Schema.decodeEffect(Schema.fromJsonString(PullMetadata));
  const decodeMergeBase = Schema.decodeEffect(Schema.fromJsonString(PullMergeBase));

  const pull = Effect.fn("ReadingPath.prTarget")(function* (
    input: Extract<ReadingTarget, { kind: "pr" }>,
  ) {
    const target = { ...input, repoSlug: input.repoSlug.toLowerCase() };
    const slug = target.repoSlug;
    const key = "pr:" + slug + "#" + target.pullNumber;
    const mounted = target.projectId === undefined ? [] : yield* roots(target.projectId);
    const matches = yield* Effect.filter(
      mounted,
      (repo) =>
        source.git(repo, ["config", "--get-regexp", "^remote\\..*\\.url$"], { probe: true }).pipe(
          Effect.map(({ stdout }) =>
            stdout.split("\n").some((line) => {
              const remote = parseGitRemoteRepository(line.slice(line.indexOf(" ") + 1));
              return remote?.host === "github.com" && remote.path === slug;
            }),
          ),
        ),
      { concurrency: 4 },
    );
    const installed = matches[0] ?? null;
    const cwd = installed?.cwd ?? mounted[0]?.cwd ?? process.cwd();
    return yield* Effect.gen(function* () {
      const json = yield* gh(cwd, [
        "pr",
        "view",
        String(target.pullNumber),
        "--repo",
        "github.com/" + slug,
        "--json",
        "title,baseRefName,baseRefOid,headRefName,headRefOid",
      ]);
      const meta = yield* decodePull(json).pipe(
        Effect.mapError((cause) => new ReadingPathSourceError({ code: "github", cause })),
      );
      return {
        target,
        key,
        checkout: installed,
        title: slug + "#" + target.pullNumber + " · " + meta.title,
        headSha: meta.headRefOid,
        headRef: meta.headRefName,
        baseRef: meta.baseRefName,
        baseSha: meta.baseRefOid,
        sha: snapshotSha(meta.baseRefOid, meta.headRefOid),
        needsMergeBase: true,
        worktree: null,
      } satisfies Observation;
    }).pipe(
      Effect.catchTags({
        ReadingPathSourceError: Effect.fn("ReadingPath.offlinePull")(function* (error) {
          if (error.code !== "github") return yield* error;
          for (const checkout of matches) {
            const ref = "refs/pull/" + target.pullNumber;
            const headSha =
              (yield* source.commit(checkout, ref + "/head")) ??
              (yield* source.commit(
                checkout,
                "refs/remotes/origin/pull/" + target.pullNumber + "/head",
              ));
            if (!headSha) continue;
            const pinnedBase = yield* source.commit(checkout, ref + "/base");
            const base = pinnedBase
              ? {
                  ref: ref + "/base",
                  sha: (yield* source.mergeBase(checkout, pinnedBase, headSha)) ?? pinnedBase,
                }
              : yield* source.defaultBase(checkout, headSha);
            return {
              target,
              key,
              checkout,
              title: slug + "#" + target.pullNumber,
              headSha,
              headRef: ref + "/head",
              baseRef: base.ref,
              baseSha: base.sha,
              sha: snapshotSha(base.sha, headSha),
              needsMergeBase: false,
              worktree: null,
            } satisfies Observation;
          }
          return yield* error;
        }),
      }),
    );
  });

  const captureCheckout = Effect.fn("ReadingPath.captureCheckout")(function* (
    observation: Observation,
  ) {
    const { checkout, baseSha, headSha, target } = observation;
    if (checkout && !observation.needsMergeBase) return { checkout, baseSha };
    if (checkout) {
      const merge = yield* source.mergeBase(checkout, baseSha, headSha);
      if (merge) return { checkout, baseSha: merge };
    }
    if (target.kind !== "pr") return yield* new ReadingPathInvalid({ code: "repository" });
    const comparison = yield* gh(checkout?.cwd ?? process.cwd(), [
      "api",
      "--hostname",
      "github.com",
      "repos/" + target.repoSlug + "/compare/" + baseSha + "..." + headSha + "?per_page=1&page=2",
    ]);
    const {
      merge_base_commit: { sha },
    } = yield* decodeMergeBase(comparison).pipe(
      Effect.mapError((cause) => new ReadingPathSourceError({ code: "github", cause })),
    );
    const cwd = yield* fs
      .makeTempDirectoryScoped({ prefix: "pipeline-reading-pr-" })
      .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
    yield* source.git({ cwd }, ["init", "--bare", "--quiet"]);
    const temporary = { cwd, bare: true } as const;
    yield* source.git(temporary, [
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "fetch",
      "--quiet",
      "--depth=1",
      "--no-tags",
      "--no-write-fetch-head",
      "https://github.com/" + target.repoSlug + ".git",
      ...new Set([sha, headSha]),
    ]);
    return { checkout: temporary, baseSha: sha };
  });

  return { list, local, pull, captureCheckout, source, mounted, gh };
});
