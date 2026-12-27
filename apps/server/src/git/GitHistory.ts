import {
  GitHistoryError,
  GitHistoryLog,
  GitHistoryRepository,
  type GitHistoryDetail,
  type GitHistoryDetailInput,
  type GitHistoryDiff,
  type GitHistoryDiffInput,
  type GitHistoryFetchInput,
  type GitHistoryFetchResult,
  type GitHistoryFileContents,
  type GitHistoryFileContentsInput,
  type GitHistoryGenerateCommitMessageInput,
  type GitHistoryGenerateCommitMessageResult,
  type GitHistoryLogInput,
  type GitHistoryMutationInput,
  type GitHistoryMutationResult,
  type GitHistoryStashFiles,
  type GitHistoryStashFilesInput,
  type GitHistoryTarget,
  type GitHistoryWorkingTree,
  type GitHistoryWorkingTreeInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { generateHistoryCommitMessage, runHistoryMutation } from "./gitHistoryMutations.ts";
import { HISTORY_FORMAT, parseHistoryCommits } from "./gitHistoryParsing.ts";
import {
  originalParents,
  readGitHistory,
  readHistoryDetail,
  readHistoryDiff,
  readHistoryFileContents,
  readHistoryStashFiles,
  readHistoryWorkingTree,
  runGitHistory,
} from "./gitHistoryReads.ts";

export class GitHistory extends Context.Service<
  GitHistory,
  {
    readonly repository: (
      input: GitHistoryTarget,
    ) => Effect.Effect<GitHistoryRepository, GitHistoryError>;
    readonly log: (input: GitHistoryLogInput) => Effect.Effect<GitHistoryLog, GitHistoryError>;
    readonly detail: (
      input: GitHistoryDetailInput,
    ) => Effect.Effect<GitHistoryDetail, GitHistoryError>;
    readonly diff: (input: GitHistoryDiffInput) => Effect.Effect<GitHistoryDiff, GitHistoryError>;
    readonly fileContents: (
      input: GitHistoryFileContentsInput,
    ) => Effect.Effect<GitHistoryFileContents, GitHistoryError>;
    readonly workingTree: (
      input: GitHistoryWorkingTreeInput,
    ) => Effect.Effect<GitHistoryWorkingTree, GitHistoryError>;
    readonly stashFiles: (
      input: GitHistoryStashFilesInput,
    ) => Effect.Effect<GitHistoryStashFiles, GitHistoryError>;
    readonly fetch: (
      input: GitHistoryFetchInput,
    ) => Effect.Effect<GitHistoryFetchResult, GitHistoryError>;
    readonly mutate: (
      input: GitHistoryMutationInput,
      guardBeforeExecute?: (root: string) => Effect.Effect<string | null>,
    ) => Effect.Effect<GitHistoryMutationResult, GitHistoryError>;
    readonly generateCommitMessage: (
      input: GitHistoryGenerateCommitMessageInput,
    ) => Effect.Effect<GitHistoryGenerateCommitMessageResult, GitHistoryError>;
  }
>()("t3/git/GitHistory") {}

const invalidOutput = (cause?: unknown) => GitHistoryError.fromCause("invalidOutput", cause);
const parseCommits = (stdout: string) =>
  Effect.try({ try: () => parseHistoryCommits(stdout), catch: invalidOutput });
const decodeRepository = Schema.decodeUnknownEffect(GitHistoryRepository);
const decodeLog = Schema.decodeUnknownEffect(GitHistoryLog);

const remotes = Effect.fn("GitHistory.remotes")(function* (cwd: string) {
  return (yield* readGitHistory(cwd, ["remote"])).split("\n").filter(Boolean);
});

const readOptionalConfig = Effect.fn("GitHistory.readOptionalConfig")(function* (
  cwd: string,
  key: string,
) {
  const res = yield* runGitHistory(cwd, ["config", "--get", key], true);
  if (res.exitCode !== 0) return null;
  const trimmed = res.stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
});

const repository = Effect.fn("GitHistory.repository")(function* ({ cwd }: GitHistoryTarget) {
  const root = (yield* readGitHistory(cwd, ["rev-parse", "--show-toplevel"])).trim();
  const headResult = yield* runGitHistory(
    cwd,
    ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    true,
  );
  if (headResult.exitCode !== 0 && headResult.exitCode !== 1)
    return yield* new GitHistoryError({ reason: "git" });
  const branch = yield* runGitHistory(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], true);
  if (branch.exitCode !== 0 && branch.exitCode !== 1)
    return yield* new GitHistoryError({ reason: "git" });
  const lines = (yield* readGitHistory(cwd, [
    "for-each-ref",
    "--count=2001",
    "--format=%(refname)%00%(objecttype)%00%(objectname)%00%(*objectname)%00%(*objecttype)%00%(upstream:short)",
    "refs/heads",
    "refs/remotes",
    "refs/tags",
  ]))
    .trimEnd()
    .split("\n")
    .filter(Boolean);
  const refs = lines.slice(0, 2000).flatMap((line) => {
    const [name, type, sha, peeled, peeledType, upstream] = line.split("\0");
    if (type !== "commit" && peeledType !== "commit") return [];
    return [
      {
        name,
        sha: type === "commit" ? sha : peeled,
        kind: name?.startsWith("refs/heads/")
          ? "local"
          : name?.startsWith("refs/remotes/")
            ? "remote"
            : "tag",
        upstream: upstream?.trim() ? upstream.trim() : null,
      },
    ];
  });
  const [userName, userEmail] = yield* Effect.all([
    readOptionalConfig(cwd, "user.name"),
    readOptionalConfig(cwd, "user.email"),
  ]);
  return yield* decodeRepository({
    root,
    head: headResult.exitCode === 0 ? headResult.stdout.trim() : null,
    branch: branch.exitCode === 0 ? branch.stdout.trim() : null,
    shallow:
      (yield* readGitHistory(cwd, ["rev-parse", "--is-shallow-repository"])).trim() === "true",
    refs,
    remotes: yield* remotes(cwd),
    truncated: lines.length > 2000,
    userName,
    userEmail,
  }).pipe(Effect.mapError(invalidOutput));
});

const log = Effect.fn("GitHistory.log")(function* (input: GitHistoryLogInput) {
  if (input.tips.length === 0) return { commits: [], nextOffset: null };
  const args = [
    "log",
    "--stdin",
    "--topo-order",
    "--full-history",
    "--no-show-signature",
    "--encoding=UTF-8",
    "-z",
    `--format=${HISTORY_FORMAT}`,
    "--max-count=101",
    `--skip=${input.offset}`,
    "--fixed-strings",
    "--regexp-ignore-case",
  ];
  if (input.query) args.push(`--grep=${input.query}`);
  if (input.author) args.push(`--author=${input.author}`);
  if (input.since !== undefined) args.push(`--since-as-filter=@${input.since}`);
  if (input.until !== undefined) args.push(`--until=@${input.until}`);
  args.push("--");
  if (input.path) args.push(`:(top,literal)${input.path}`);
  const parsed = yield* parseCommits(
    yield* readGitHistory(input.cwd, args, `${[...new Set(input.tips)].join("\n")}\n`),
  );
  const shallow =
    (yield* readGitHistory(input.cwd, ["rev-parse", "--is-shallow-repository"])).trim() === "true";
  const commits = shallow
    ? yield* Effect.forEach(
        parsed,
        (commit) =>
          commit.parents.length > 0
            ? Effect.succeed(commit)
            : originalParents(input.cwd, commit.sha).pipe(
                Effect.map((parents) => ({ ...commit, parents })),
              ),
        { concurrency: 2 },
      )
    : parsed;
  return yield* decodeLog({
    commits: commits.slice(0, 100),
    nextOffset: commits.length > 100 ? input.offset + 100 : null,
  }).pipe(Effect.mapError(invalidOutput));
});

const fetch = Effect.fn("GitHistory.fetch")(function* (input: GitHistoryFetchInput) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const available = yield* remotes(input.cwd);
  if (input.remote !== undefined && !available.includes(input.remote))
    return yield* new GitHistoryError({ reason: "invalidRemote" });
  const selected = input.remote === undefined ? available : [input.remote];
  return yield* Effect.forEach(
    selected,
    (remote) =>
      git
        .execute({
          operation: "GitHistory.fetch",
          cwd: input.cwd,
          args: [
            "fetch",
            "--no-tags",
            "--refmap=",
            "--no-prune",
            "--no-prune-tags",
            "--no-recurse-submodules",
            "--no-auto-maintenance",
            "--",
            remote,
            `+refs/heads/*:refs/remotes/${remote}/*`,
          ],
          timeoutMs: 60_000,
          maxOutputBytes: 8192,
          env: { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
        })
        .pipe(
          Effect.as({ remote, error: null as string | null }),
          Effect.catchTags({
            GitCommandError: (cause) =>
              Effect.succeed({
                remote,
                error:
                  cause.reason ??
                  "Fetch failed. Check the server's Git credentials and connection.",
              }),
          }),
        ),
    { concurrency: 1 },
  );
});

const make = Effect.gen(function* () {
  type BaseServices = GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path;
  const baseContext = yield* Effect.context<BaseServices>();
  const textGenOpt = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const settingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const provide = <A, E>(effect: Effect.Effect<A, E, BaseServices>) => {
    let provided = Effect.provide(effect, baseContext);
    if (Option.isSome(textGenOpt)) {
      provided = Effect.provideService(provided, TextGeneration.TextGeneration, textGenOpt.value);
    }
    if (Option.isSome(settingsOpt)) {
      provided = Effect.provideService(
        provided,
        ServerSettings.ServerSettingsService,
        settingsOpt.value,
      );
    }
    return provided;
  };

  return GitHistory.of({
    repository: Effect.fn("GitHistory.repository")((input) => provide(repository(input))),
    log: Effect.fn("GitHistory.log")((input) => provide(log(input))),
    detail: Effect.fn("GitHistory.detail")((input) => provide(readHistoryDetail(input))),
    diff: Effect.fn("GitHistory.diff")((input) => provide(readHistoryDiff(input))),
    fileContents: Effect.fn("GitHistory.fileContents")((input) =>
      provide(readHistoryFileContents(input)),
    ),
    workingTree: Effect.fn("GitHistory.workingTree")((input) =>
      provide(readHistoryWorkingTree(input)),
    ),
    stashFiles: Effect.fn("GitHistory.stashFiles")((input) =>
      provide(readHistoryStashFiles(input)),
    ),
    fetch: Effect.fn("GitHistory.fetch")((input) => provide(fetch(input))),
    mutate: Effect.fn("GitHistory.mutate")((input, guardBeforeExecute) =>
      provide(runHistoryMutation(input, guardBeforeExecute)),
    ),
    generateCommitMessage: Effect.fn("GitHistory.generateCommitMessage")((input) =>
      provide(generateHistoryCommitMessage(input)),
    ),
  });
});

export const layer = Layer.effect(GitHistory, make);
