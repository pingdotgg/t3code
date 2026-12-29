import type * as Api from "@t3tools/contracts/pipelineReadingPath";
import { ReadingPathConflict, ReadingPathInvalid } from "@t3tools/contracts/pipelineReadingPath";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { diffArrays, diffWordsWithSpace } from "diff";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Snapshot keys are computed synchronously from workspace metadata.
import * as NodeCrypto from "node:crypto";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import { GitObject, restricted, ReadingPathSourceError } from "./gitSource.ts";
import type { makeTargets } from "./targets.ts";
import { makeNavigation } from "./navigation.ts";

const snapshotId = (parts: readonly unknown[]) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
function sourceLines(content: string) {
  const lines = content.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const pulls = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        number: Schema.Int,
        title: Schema.String,
        baseRefName: Schema.String,
        baseRefOid: GitObject,
        headRefName: Schema.String,
        headRefOid: GitObject,
      }),
    ),
  ),
);
type Change = Api.WorkspaceSnapshot["changes"][number];
type Hunk = Api.WorkbenchDocument["hunks"][number];
type Range = Hunk["additions"][number];

function compare(base: string, head: string): Api.WorkbenchDocument {
  if (base === head) return { base, head, hunks: [] };
  const before = sourceLines(base),
    after = sourceLines(head);
  const minLen = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < minLen && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midBeforeLen = before.length - prefix - suffix;
  const midAfterLen = after.length - prefix - suffix;
  if (midBeforeLen === 0 && midAfterLen === 0) return { base, head, hunks: [] };
  const changes: ReadonlyArray<{
    readonly added?: boolean;
    readonly removed?: boolean;
    readonly count: number;
  }> =
    midBeforeLen === 0
      ? [{ added: true, removed: false, count: midAfterLen }]
      : midAfterLen === 0
        ? [{ removed: true, added: false, count: midBeforeLen }]
        : midBeforeLen === 1 && midAfterLen === 1
          ? [
              { removed: true, added: false, count: 1 },
              { added: true, removed: false, count: 1 },
            ]
          : (diffArrays(
              before.slice(prefix, before.length - suffix),
              after.slice(prefix, after.length - suffix),
              { timeout: 180 },
            ) ?? [
              { removed: true, added: false, count: midBeforeLen },
              { added: true, removed: false, count: midAfterLen },
            ]);
  let first = 1 + prefix,
    oldFirst = 1 + prefix;
  const hunks: Hunk[] = [];
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i]!;
    if (!change.removed && !change.added) {
      first += change.count;
      oldFirst += change.count;
      continue;
    }
    const removed = change.removed ? change.count : 0;
    const added = change.added ? change.count : changes[i + 1]?.added ? changes[++i]!.count : 0;
    const additions: Range[] = [],
      deletions: Range[] = [];
    for (let j = 0; j < Math.min(removed, added, 500); j++) {
      const left = before[oldFirst + j - 1]!,
        right = after[first + j - 1]!;
      if (left.length + right.length > 3000) continue;
      let l = 0,
        r = 0;
      for (const part of diffWordsWithSpace(left, right, { maxEditLength: 128 }) ?? []) {
        if (part.added) additions.push({ line: first + j, from: r, to: r + part.value.length });
        if (part.removed)
          deletions.push({ line: oldFirst + j, from: l, to: l + part.value.length });
        if (!part.added) l += part.value.length;
        if (!part.removed) r += part.value.length;
      }
    }
    hunks.push({ first, oldFirst, added, removed, additions, deletions });
    first += added;
    oldFirst += removed;
  }
  return { head, base, hunks };
}

function changedFiles(names: string, stats: string) {
  const counts = new Map<string, { add: number; del: number }>();
  const rows = stats.split("\0");
  for (let i = 0; i < rows.length - 1; i++) {
    const row = rows[i]!;
    const [add, del] = row.split("\t", 2);
    const path = row.slice(row.indexOf("\t", row.indexOf("\t") + 1) + 1) || rows[(i += 2)];
    if (path) counts.set(path, { add: Number(add) || 0, del: Number(del) || 0 });
  }
  const entries = names.split("\0");
  const result: Change[] = [];
  for (let i = 0; i < entries.length - 1;) {
    const kind = entries[i++]?.[0];
    const oldPath = kind === "R" ? entries[i++] : undefined;
    const path = entries[i++];
    if (!path || restricted(path) || (oldPath && restricted(oldPath))) continue;
    result.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      status: kind === "R" || kind === "A" || kind === "D" ? kind : "M",
      ...(counts.get(path) ?? { add: 0, del: 0 }),
    });
  }
  return result;
}

type Snapshot = {
  projectId: string;
  cwd: string;
  data: Api.WorkspaceSnapshot;
  paths: Set<string>;
  changesByPath: Map<string, Change>;
};
type PullInfo = {
  readonly number: number;
  readonly title: string;
  readonly baseRefName?: string | undefined;
  readonly baseRefOid?: string | null | undefined;
};
const PULL_CACHE_TTL_MS = 60_000;
const PULL_PROBE_FAILURE_TTL_MS = 30_000;
const PULL_PROBE_TIMEOUT_MS = 2_500;
const MAX_DOC_CACHE_ENTRIES = 32;
const MAX_DOC_CACHE_CHARS = 16_000_000;
const RACY_MTIME_WINDOW_MS = 5;

export const makeWorkbench = Effect.fn("DiffWorkbench.make")(function* (
  targets: Effect.Success<typeof makeTargets>,
) {
  const { source } = targets;
  const navigation = yield* makeNavigation;
  const entries = yield* WorkspaceEntries.WorkspaceEntries;
  const snapshots = new Map<string, Snapshot>();
  const docCache = new Map<
    string,
    { readonly stamp: string; readonly chars: number; readonly doc: Api.WorkbenchDocument }
  >();
  let docCacheChars = 0;
  const pullCache = new Map<
    string,
    { readonly expiresAt: number; readonly pull: PullInfo | undefined }
  >();
  function cacheDocument(key: string, stamp: string, doc: Api.WorkbenchDocument) {
    const chars = doc.base.length + doc.head.length;
    if (chars > MAX_DOC_CACHE_CHARS) return;
    const prev = docCache.get(key);
    if (prev) {
      docCacheChars -= prev.chars;
      docCache.delete(key);
    }
    docCache.set(key, { stamp, chars, doc });
    docCacheChars += chars;
    while (docCache.size > MAX_DOC_CACHE_ENTRIES || docCacheChars > MAX_DOC_CACHE_CHARS) {
      const oldestKey = docCache.keys().next().value;
      if (oldestKey === undefined) break;
      docCacheChars -= docCache.get(oldestKey)!.chars;
      docCache.delete(oldestKey);
    }
  }
  function cachePull(key: string, pull: PullInfo | undefined, expiresAt: number) {
    pullCache.delete(key);
    pullCache.set(key, { expiresAt, pull });
    if (pullCache.size > 32) pullCache.delete(pullCache.keys().next().value!);
  }
  function remember(
    input: typeof Api.WorkspaceRequest.Type,
    cwd: string,
    workspace: Omit<Api.WorkspaceSnapshot, "snapshot">,
  ) {
    const { head, branch, mergeBase, changes, files } = workspace;
    const snapshot = snapshotId([
      input.projectId,
      cwd,
      head,
      branch,
      mergeBase,
      changes,
      files,
      input.revision,
    ]);
    const data = { ...workspace, snapshot };
    snapshots.delete(snapshot);
    snapshots.set(snapshot, {
      projectId: input.projectId,
      cwd,
      data,
      paths: new Set(files),
      changesByPath: new Map(changes.map((change) => [change.path, change])),
    });
    if (snapshots.size > 24) snapshots.delete(snapshots.keys().next().value!);
    return data;
  }

  const localPull = Effect.fn("DiffWorkbench.localPull")(function* (
    repo: { cwd: string },
    number: number,
    head: string,
  ) {
    const ref = "refs/pull/" + number;
    const tip =
      (yield* source.commit(repo, ref + "/head")) ??
      (yield* source.commit(repo, "refs/remotes/origin/pull/" + number + "/head"));
    if (tip !== head) return undefined;
    const baseRefName = ref + "/base";
    const baseRefOid = yield* source.commit(repo, baseRefName);
    return {
      number,
      title: "#" + number,
      baseRefName: baseRefOid ? baseRefName : undefined,
      baseRefOid,
    };
  });
  const workspace = Effect.fn("DiffWorkbench.workspace")(function* (
    input: typeof Api.WorkspaceRequest.Type,
  ) {
    const roots = yield* targets.mounted(input);
    if (!Array.isArray(roots)) {
      if (input.service || input.pullNumber)
        return yield* new ReadingPathInvalid({ code: "repository" });
      const index = yield* entries
        .list({ cwd: roots.cwd })
        .pipe(Effect.mapError((cause) => new ReadingPathSourceError({ code: "workspace", cause })));
      const files = index.entries.flatMap((entry) =>
        entry.kind === "file" && !restricted(entry.path) ? [entry.path] : [],
      );
      return remember(input, roots.cwd, {
        services: [],
        active: roots.name,
        branch: "",
        head: "",
        pull: null,
        baseRef: "",
        mergeBase: "",
        files,
        changes: [],
      });
    }
    const repos = yield* Effect.forEach(
      roots,
      (root) =>
        Effect.gen(function* () {
          const [{ stdout: branch }, { stdout: url }] = yield* Effect.all(
            [
              source.git(root, ["branch", "--show-current"]),
              source.git(root, ["remote", "get-url", "origin"], { probe: true }),
            ],
            { concurrency: 2 },
          );
          return {
            ...root,
            branch: branch.trim() || "HEAD",
            remote: parseGitRemoteRepository(url.trim()),
          };
        }),
      { concurrency: 4 },
    );
    const service = input.service;
    const repo = service
      ? repos.find(
          (r) =>
            r.name === service || r.cwd === service || r.remote?.path === service.toLowerCase(),
        )
      : repos[0];
    if (!repo) return yield* new ReadingPathInvalid({ code: "repository" });
    const { branch, cwd } = repo;
    const head = yield* source.commit(repo, "HEAD");
    const now = yield* Clock.currentTimeMillis;
    const branches = yield* Effect.forEach(
      repos,
      (root) => {
        const explicitPull = root === repo && input.pullNumber !== undefined;
        const isDefaultBranch = root.branch === "main" || root.branch === "master";
        if (
          root.remote?.host !== "github.com" ||
          root.branch === "HEAD" ||
          (root === repo && !head) ||
          (isDefaultBranch && !explicitPull)
        ) {
          return Effect.undefined;
        }
        const cacheKey = `${root.remote.path}\0${root.branch}\0${explicitPull ? input.pullNumber : ""}`;
        const cached = pullCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
          return Effect.succeed(cached.pull);
        }
        return targets
          .gh(
            root.cwd,
            [
              "pr",
              "list",
              "--repo",
              "github.com/" + root.remote.path,
              "--state",
              "open",
              "--head",
              root.branch,
              "--json",
              "number,title,baseRefName,baseRefOid,headRefName,headRefOid",
            ],
            explicitPull ? undefined : { timeoutMs: PULL_PROBE_TIMEOUT_MS },
          )
          .pipe(
            Effect.flatMap(pulls),
            Effect.map((items) => {
              const found = items.find(
                (item) =>
                  item.headRefName === root.branch &&
                  (!explicitPull || input.pullNumber === item.number),
              );
              cachePull(cacheKey, found, now + PULL_CACHE_TTL_MS);
              return found;
            }),
            Effect.catch(() => {
              if (explicitPull && head) return localPull(repo, input.pullNumber!, head);
              cachePull(cacheKey, undefined, now + PULL_PROBE_FAILURE_TTL_MS);
              return Effect.undefined;
            }),
          );
      },
      { concurrency: 4 },
    );
    const metadata = branches[repos.indexOf(repo)];
    if (input.pullNumber && !metadata) return yield* new ReadingPathInvalid({ code: "reference" });
    const base = yield* source.defaultBase(
      repo,
      head ?? "",
      metadata?.baseRefOid ??
        (head && (branch === "main" || branch === "master") ? "HEAD" : undefined),
    );
    const diff = (flag: string) =>
      source.git(repo, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "-M",
        flag,
        "-z",
        base.sha,
        "--",
        ":(exclude,glob,icase)**/.env*",
        ":(exclude,glob,icase)**/auth.json",
        ":(exclude,glob,icase)**/.npmrc",
        ":(exclude,glob,icase)**/*.pem",
        ":(exclude,glob,icase)**/*.key",
      ]);
    const [paths, names, stats, extra] = yield* Effect.all(
      [
        source.paths(repo),
        diff("--name-status"),
        diff("--numstat"),
        source.git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]),
      ],
      { concurrency: 4 },
    );
    const changes = changedFiles(names.stdout, stats.stdout);
    const untracked = extra.stdout.split("\0").filter((path) => paths.has(path));
    changes.push(
      ...(yield* Effect.forEach(
        untracked,
        (path, index) =>
          Effect.gen(function* () {
            const text = index < 200 ? yield* source.worktreeFile(repo, path) : null;
            return { status: "A" as const, path, add: text ? sourceLines(text).length : 0, del: 0 };
          }),
        { concurrency: 4 },
      )),
    );
    const deleted = new Set(
      changes.filter((change) => change.status === "D").map((change) => change.path),
    );
    const files = [...paths].filter((name) => !deleted.has(name)).sort();
    return remember(input, cwd, {
      services: repos.map(({ name, branch }, index) => ({
        name,
        branch,
        ...(branches[index] ? { pullNumber: branches[index].number } : {}),
      })),
      active: repo.name,
      branch,
      head: head ?? "",
      pull: metadata ? { number: metadata.number, title: metadata.title } : null,
      baseRef: metadata?.baseRefName ?? base.ref,
      mergeBase: base.sha,
      files,
      changes,
    });
  });

  const resolve = Effect.fn("DiffWorkbench.resolve")(function* (
    input: typeof Api.SearchRequest.Type | typeof Api.DocumentRequest.Type,
  ) {
    const current = snapshots.get(input.snapshot);
    if (!current || current.projectId !== input.projectId) return yield* new ReadingPathConflict();
    const { data } = current;
    if ("path" in input && !current.paths.has(input.path) && !current.changesByPath.has(input.path))
      return yield* new ReadingPathInvalid({ code: "file" });
    if (data.services.length && (yield* source.commit(current, "HEAD") ?? "") !== data.head)
      return yield* new ReadingPathConflict();
    return current;
  });
  const document = Effect.fn("DiffWorkbench.document")(function* (
    input: typeof Api.DocumentRequest.Type,
  ) {
    const current = yield* resolve(input);
    const { data } = current;
    const change = current.changesByPath.get(input.path);
    const cacheKey = `${input.snapshot}\0${input.path}`;
    const stampInfo =
      change?.status === "D"
        ? { stamp: "D", mtimeMs: 0 }
        : yield* source.worktreeStamp(current, input.path);
    if (stampInfo !== null) {
      const cached = docCache.get(cacheKey);
      if (cached && cached.stamp === stampInfo.stamp) {
        const now = yield* Clock.currentTimeMillis;
        if (change?.status === "D" || now - stampInfo.mtimeMs >= RACY_MTIME_WINDOW_MS) {
          docCache.delete(cacheKey);
          docCache.set(cacheKey, cached);
          return cached.doc;
        }
      }
    }
    const head = change?.status === "D" ? "" : yield* source.worktreeFile(current, input.path);
    const base = !change
      ? head
      : change.status === "A"
        ? ""
        : yield* source.blob(current, data.mergeBase, change.oldPath ?? input.path);
    if (base === null || head === null) return yield* new ReadingPathInvalid({ code: "file" });
    const doc = compare(base, head);
    if (stampInfo !== null) cacheDocument(cacheKey, stampInfo.stamp, doc);
    return doc;
  });
  const inspect = Effect.fn("DiffWorkbench.inspect")(function* (
    input: typeof Api.InspectRequest.Type,
  ) {
    const { cwd, data } = yield* resolve(input);
    const result = yield* navigation.inspect(cwd, data, input);
    if (input.operation !== "vision" || !result.vision.length || !data.head) return result;
    const lines = [...new Set(result.vision.map((hint) => hint.line))];
    const blame = yield* source
      .git(
        { cwd },
        [
          "blame",
          "--line-porcelain",
          "--no-textconv",
          ...lines.flatMap((line) => ["-L", `${line},${line}`]),
          "--",
          input.path,
        ],
        { probe: true, maxOutputBytes: 2 * 1024 * 1024 },
      )
      .pipe(Effect.orElseSucceed(() => null));
    if (!blame || blame.exitCode !== 0 || blame.stdoutTruncated) return result;
    const authors = new Map<number, string>();
    for (const match of blame.stdout.matchAll(/^([a-f0-9]+) \d+ (\d+)(?: \d+)?\nauthor (.+)$/gm)) {
      if (!/^0+$/.test(match[1]!)) authors.set(Number(match[2]), match[3]!);
    }
    return {
      ...result,
      vision: result.vision.map((hint) => {
        const author = authors.get(hint.line);
        return author ? { ...hint, author } : hint;
      }),
    };
  });
  const search = Effect.fn("DiffWorkbench.search")(function* (
    input: typeof Api.SearchRequest.Type,
  ) {
    const { cwd, data } = yield* resolve(input);
    return yield* navigation.search(cwd, data, input);
  });
  return { workspace, document, inspect, search };
});
