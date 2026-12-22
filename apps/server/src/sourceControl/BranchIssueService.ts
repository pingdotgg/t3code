import {
  BranchIssue,
  BranchIssueError,
  parseBranchIssueUrl,
  type BranchIssuesInput,
  type BranchIssuesUpdateInput,
  type BranchIssueDetail,
  type BranchIssuesResult,
  type IssueBranchesInput,
  type IssueBranchesResult,
  SourceControlProviderError,
} from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as Providers from "./SourceControlProviderRegistry.ts";

export class BranchIssueService extends Context.Service<
  BranchIssueService,
  {
    readonly list: (
      input: BranchIssuesInput,
    ) => Effect.Effect<typeof BranchIssuesResult.Type, BranchIssueError>;
    readonly read: (
      input: BranchIssuesInput & { readonly url: string },
    ) => Effect.Effect<BranchIssueDetail, BranchIssueError>;
    readonly update: (input: BranchIssuesUpdateInput) => Effect.Effect<void, BranchIssueError>;
    readonly branches: (
      input: typeof IssueBranchesInput.Type,
    ) => Effect.Effect<typeof IssueBranchesResult.Type, BranchIssueError>;
  }
>()("t3/sourceControl/BranchIssueService") {}

const isBranchIssueError = Schema.is(BranchIssueError);
const isProviderError = Schema.is(SourceControlProviderError);
const LIST_CACHE_TTL = Duration.seconds(60);
const LIST_CACHE_CAPACITY = 256;
const listCacheKey = (input: Pick<BranchIssuesInput, "cwd" | "branch">) =>
  JSON.stringify([input.cwd, input.branch]);
const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const StoredIssues = Schema.fromJsonString(Schema.Array(BranchIssue));
const decodeStored = Schema.decodeEffect(StoredIssues);
const encodeStored = Schema.encodeEffect(StoredIssues);

const hasStandardBranchTrackingFetchRefspec = (stdout: string, remoteName: string): boolean => {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.some((line) => line.startsWith("^"))) return false;
  const standard = `refs/heads/*:refs/remotes/${remoteName}/*`;
  return lines.some((line) => line === `+${standard}` || line === standard);
};

const make = Effect.gen(function* () {
  const digester = yield* Digest.Digest;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const providers = yield* Providers.SourceControlProviderRegistry;
  const branchLocks = yield* KeyedLock.make<string>();
  const remoteProbeBranches = new Set<string>();
  const rememberRemoteProbeBranch = (branchKey: string) => {
    remoteProbeBranches.delete(branchKey);
    remoteProbeBranches.add(branchKey);
    if (remoteProbeBranches.size > LIST_CACHE_CAPACITY) {
      const oldest = remoteProbeBranches.values().next().value;
      if (oldest !== undefined) remoteProbeBranches.delete(oldest);
    }
  };
  const resolve = Effect.fn("BranchIssueService.resolve")(function* (input: BranchIssuesInput) {
    const handle = yield* providers.resolveHandle({ cwd: input.cwd });
    if (!handle.context || !handle.provider.issues)
      return yield* new BranchIssueError({ operation: "resolve", reason: "unsupported" });
    const identity = yield* encodeIdentity([
      normalizeGitRemoteUrl(handle.context.remoteUrl),
      input.branch,
    ]);
    const hash = yield* digester.digest(Digest.sha256, new TextEncoder().encode(identity));
    const key = `t3issues.${Hex.encode(hash)}.links`;
    return { ...handle, context: handle.context, capability: handle.provider.issues, key };
  });
  const stored = Effect.fn("BranchIssueService.stored")(function* (cwd: string, key: string) {
    const value = yield* git.readConfigValue(cwd, key);
    return value === null ? [] : yield* decodeStored(value);
  });
  const isPublished = Effect.fn("BranchIssueService.isPublished")(function* (
    input: BranchIssuesInput,
    remoteName: string,
    options: Pick<GitVcsDriver.ExecuteGitInput, "timeoutMs"> & {
      readonly allowRemoteProbe?: boolean;
    } = {},
  ) {
    const branchKey = `${input.cwd}\0${remoteName}\0${input.branch}`;
    if (yield* git.remoteBranchExists({ cwd: input.cwd, remoteName, refName: input.branch })) {
      remoteProbeBranches.delete(branchKey);
      return true;
    }
    const timeoutOption = options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs };
    if (options.allowRemoteProbe === false && !remoteProbeBranches.has(branchKey)) {
      const [configuredRemote, configuredMerge, fetchRefspecs] = yield* Effect.all(
        [
          git.readConfigValue(input.cwd, `branch.${input.branch}.remote`),
          git.readConfigValue(input.cwd, `branch.${input.branch}.merge`),
          git.execute({
            cwd: input.cwd,
            operation: "BranchIssueService.fetchRefspecs",
            args: ["config", "--get-all", `remote.${remoteName}.fetch`],
            allowNonZeroExit: true,
            routine: true,
            ...timeoutOption,
          }),
        ],
        { concurrency: "unbounded" },
      );
      // A branch created from `origin/main` with `autoSetupMerge` tracks `refs/heads/main`, not itself.
      const tracksSameRemoteBranch =
        configuredRemote === remoteName &&
        (configuredMerge === null ||
          configuredMerge === `refs/heads/${input.branch}` ||
          configuredMerge === input.branch);
      if (
        !tracksSameRemoteBranch &&
        fetchRefspecs.exitCode === 0 &&
        hasStandardBranchTrackingFetchRefspec(fetchRefspecs.stdout, remoteName)
      ) {
        return false;
      }
    }
    const result = yield* git.execute({
      cwd: input.cwd,
      operation: "BranchIssueService.isPublished",
      args: ["ls-remote", "--heads", "--", remoteName, `refs/heads/${input.branch}`],
      ...timeoutOption,
    });
    const published = result.stdout.trim().length > 0;
    if (published) {
      rememberRemoteProbeBranch(branchKey);
    } else {
      remoteProbeBranches.delete(branchKey);
    }
    return published;
  });
  const listUncached = Effect.fn("BranchIssueService.listUncached")(
    function* (input: BranchIssuesInput) {
      let savedResult: typeof BranchIssuesResult.Type | undefined;
      return yield* Effect.gen(function* () {
        const handle = yield* resolve(input);
        const published = yield* isPublished(input, handle.context.remoteName, {
          timeoutMs: 5_000,
          allowRemoteProbe: false,
        });
        const branch = { provider: handle.provider.kind, published };
        if (!published) return { ...branch, issues: [] };
        if (handle.capability.list) {
          const issues = yield* handle.capability.list({ ...input, context: handle.context });
          return { ...branch, issues };
        }

        const savedIssues = yield* stored(input.cwd, handle.key);
        savedResult = { ...branch, issues: savedIssues };
        const issues = yield* Effect.forEach(
          savedIssues,
          (issue) =>
            handle.capability.read({ cwd: input.cwd, issue }).pipe(
              Effect.map(({ title, state }) => ({ ...issue, title, state })),
              Effect.catchTags({ SourceControlProviderError: () => Effect.succeed(issue) }),
            ),
          { concurrency: 4 },
        );
        return { ...branch, issues };
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.catchTags({
          TimeoutError: (cause) =>
            savedResult === undefined ? Effect.fail(cause) : Effect.succeed(savedResult),
        }),
      );
    },
    (effect) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isBranchIssueError(cause)
            ? cause
            : new BranchIssueError({ operation: "list", reason: "unavailable", cause }),
        ),
      ),
  );
  const listCache = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, branch] = JSON.parse(key) as [string, string];
      return listUncached({ cwd, branch });
    },
    {
      capacity: LIST_CACHE_CAPACITY,
      // Only successes are kept; a failed or timed-out lookup retries immediately.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_CACHE_TTL : Duration.zero),
    },
  );
  const list = Effect.fn("BranchIssueService.list")(function* (input: BranchIssuesInput) {
    return yield* Cache.get(listCache, listCacheKey(input));
  });
  const read = Effect.fn("BranchIssueService.read")(
    function* (input: BranchIssuesInput & { readonly url: string }) {
      const handle = yield* resolve(input);
      const issue = parseBranchIssueUrl(input.url);
      if (!issue || issue.provider !== handle.provider.kind)
        return yield* new BranchIssueError({ operation: "read", reason: "invalid-link" });
      return yield* handle.capability.read({ cwd: input.cwd, issue });
    },
    Effect.mapError((cause) =>
      isBranchIssueError(cause)
        ? cause
        : new BranchIssueError({ operation: "read", reason: "unavailable", cause }),
    ),
  );
  const update = Effect.fn("BranchIssueService.update")(
    function* (input: BranchIssuesUpdateInput) {
      const handle = yield* resolve(input);
      if (
        input.action === "associate" &&
        !(yield* isPublished(input, handle.context.remoteName, { timeoutMs: 10_000 }))
      )
        return yield* new BranchIssueError({ operation: "update", reason: "unpublished" });
      const refs = input.urls.map(parseBranchIssueUrl);
      if (refs.some((issue) => !issue || issue.provider !== handle.provider.kind))
        return yield* new BranchIssueError({ operation: "update", reason: "invalid-link" });
      const unique = new Map(refs.flatMap((issue) => (issue ? [[issue.url, issue] as const] : [])));
      const remoteBacked =
        handle.capability.list !== undefined && handle.capability.update !== undefined;
      yield* branchLocks.withLock(
        handle.key,
        Effect.gen(function* () {
          const current = remoteBacked
            ? new Map<string, BranchIssue>()
            : new Map((yield* stored(input.cwd, handle.key)).map((issue) => [issue.url, issue]));
          const remote = handle.capability.list
            ? yield* handle.capability.list({ ...input, context: handle.context })
            : [];
          const existingIssues = handle.capability.list ? remote : [...current.values()];
          if (
            input.action === "associate" &&
            new Set([...existingIssues.map((issue) => issue.url), ...unique.keys()]).size > 1
          )
            return yield* new BranchIssueError({ operation: "update", reason: "issue-limit" });
          for (const issue of unique.values()) {
            const existing = current.get(issue.url);
            if (input.action === "associate") {
              if (
                (existing && !handle.capability.list) ||
                remote.some((item) => item.url === issue.url)
              )
                continue;
              if (remoteBacked) {
                // Remote-backed providers read exclusively from the host, so skip the extra work-item
                // detail fetch and local git-config cache write on associate.
                yield* handle.capability.update!({ ...input, context: handle.context, issue });
                continue;
              }
              const detail = yield* handle.capability.read({ cwd: input.cwd, issue });
              if (handle.capability.update)
                yield* handle.capability.update({ ...input, context: handle.context, issue });
              current.set(issue.url, {
                ...issue,
                title: detail.title,
                state: detail.state,
                association: handle.capability.update ? ("remote" as const) : ("local" as const),
              });
            } else {
              if (handle.capability.update)
                yield* handle.capability.update({ ...input, context: handle.context, issue });
              if (remoteBacked) continue;
              current.delete(issue.url);
            }
            const value = yield* encodeStored([...current.values()]);
            yield* git.writeConfigValue({ cwd: input.cwd, key: handle.key, value });
          }
        }),
      );
      yield* Cache.invalidate(listCache, listCacheKey(input));
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isBranchIssueError(cause)
            ? cause
            : new BranchIssueError({
                operation: "update",
                reason:
                  input.action === "disassociate" &&
                  isProviderError(cause) &&
                  cause.provider === "meituan"
                    ? "unlink-failed"
                    : "failed",
                cause,
              }),
        ),
      ),
  );
  const branches = Effect.fn("BranchIssueService.branches")(
    function* (input: typeof IssueBranchesInput.Type) {
      const handle = yield* resolve({ cwd: input.cwd, branch: "HEAD" });
      const issue = parseBranchIssueUrl(input.url);
      if (!issue || issue.provider !== handle.provider.kind)
        return yield* new BranchIssueError({ operation: "branches", reason: "invalid-link" });
      const names = yield* git.listLocalBranchNames(input.cwd);
      const linked = handle.capability.branches
        ? yield* handle.capability.branches({ cwd: input.cwd, issue, context: handle.context })
        : yield* Effect.filter(
            names,
            (branch) =>
              resolve({ cwd: input.cwd, branch }).pipe(
                Effect.flatMap((target) => stored(input.cwd, target.key)),
                Effect.map((items) => items.some((item) => item.url === issue.url)),
              ),
            { concurrency: 4 },
          );
      return [...new Set([...names, ...linked])].map((name) => ({
        name,
        linked: linked.includes(name),
      }));
    },
    Effect.mapError((cause) =>
      isBranchIssueError(cause)
        ? cause
        : new BranchIssueError({ operation: "branches", reason: "unavailable", cause }),
    ),
  );
  return BranchIssueService.of({ list, read, update, branches });
});

export const layer = Layer.effect(BranchIssueService, make);
