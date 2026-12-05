#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  classifyCommit,
  formatPortReportMarkdown,
  type PortRunReport,
  type UpstreamCommit,
} from "./classifier.ts";

const PortStateSchema = Schema.Struct({
  upstreamRepo: Schema.NonEmptyString,
  upstreamBranch: Schema.NonEmptyString,
  lastReviewedSha: Schema.NonEmptyString,
  updatedAt: Schema.String,
});
type PortState = typeof PortStateSchema.Type;

const GitHubCompareResponseSchema = Schema.Struct({
  total_commits: Schema.optional(Schema.Number),
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      html_url: Schema.String,
      commit: Schema.Struct({
        message: Schema.String,
        author: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              name: Schema.optional(Schema.NullOr(Schema.String)),
              date: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    }),
  ),
});

const GitHubCommitDetailSchema = Schema.Struct({
  files: Schema.optional(
    Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        previous_filename: Schema.optional(Schema.String),
      }),
    ),
  ),
});

export class UpstreamPortScanError extends Schema.TaggedError<UpstreamPortScanError>()(
  "UpstreamPortScanError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Upstream T3 port scan failed during ${this.operation}: ${this.detail}`;
  }
}

export interface ScanUpstreamOptions {
  readonly baseSha?: string | undefined;
  readonly headRef?: string | undefined;
  readonly maxCommits?: number | undefined;
  readonly recordLog?: boolean | undefined;
}

interface FetchedCommits {
  readonly headSha: string;
  readonly commits: ReadonlyArray<UpstreamCommit>;
  readonly totalAvailable: number;
  readonly truncated: boolean;
  readonly localGit: boolean;
}

const MaxCommitsSchema = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
);

const decodePortState = Schema.decodeUnknownEffect(Schema.fromJsonString(PortStateSchema));
const encodeCompactJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodePrettyJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));
const decodeCompareResponse = Schema.decodeUnknownEffect(GitHubCompareResponseSchema);
const decodeCommitDetail = Schema.decodeUnknownEffect(GitHubCommitDetailSchema);

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const parseNextLinkUrl = (linkHeader: string | undefined): string | undefined => {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/i.exec(part.trim());
    if (match?.[1]) return match[1];
  }
  return undefined;
};

const runGit = Effect.fn("UpstreamT3Port.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  timeoutMs = 15_000,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(ChildProcess.make("git", [...args], { cwd }));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectStreamAsString(child.stdout),
          collectStreamAsString(child.stderr),
          child.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    }),
  ).pipe(Effect.timeoutOption(timeoutMs));
});

const checkCleanApply = Effect.fn("UpstreamT3Port.checkCleanApply")(function* (
  repoRoot: string,
  sha: string,
): Effect.fn.Return<boolean | undefined, never, ChildProcessSpawner.ChildProcessSpawner> {
  const result = yield* runGit(
    repoRoot,
    ["merge-tree", "--write-tree", "--merge-base", `${sha}^`, "HEAD", sha],
    10_000,
  ).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  if (result === undefined) return undefined;
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  return undefined;
});

const tryFetchViaLocalGit = Effect.fn("UpstreamT3Port.tryFetchViaLocalGit")(function* (
  repoRoot: string,
  upstreamBranch: string,
  baseSha: string,
  headRef: string,
  maxCommits: number,
): Effect.fn.Return<FetchedCommits | null, never, ChildProcessSpawner.ChildProcessSpawner> {
  return yield* Effect.gen(function* () {
    const remotesOpt = yield* runGit(repoRoot, ["remote"], 5_000);
    if (Option.isNone(remotesOpt) || remotesOpt.value.exitCode !== 0) return null;
    const remotes = remotesOpt.value.stdout
      .trim()
      .split("\n")
      .map((entry) => entry.trim());
    if (!remotes.includes("upstream")) return null;

    const fetchOpt = yield* runGit(
      repoRoot,
      ["fetch", "--quiet", "upstream", upstreamBranch],
      30_000,
    );
    if (Option.isNone(fetchOpt) || fetchOpt.value.exitCode !== 0) return null;

    const resolvedHeadRef = headRef === upstreamBranch ? `upstream/${upstreamBranch}` : headRef;
    const headOpt = yield* runGit(repoRoot, ["rev-parse", resolvedHeadRef], 5_000);
    if (Option.isNone(headOpt) || headOpt.value.exitCode !== 0) return null;
    const targetHeadSha = headOpt.value.stdout.trim();

    const logOpt = yield* runGit(
      repoRoot,
      [
        "log",
        "--first-parent",
        "--reverse",
        "--format=%H%x1f%s%x1f%an%x1f%aI",
        `${baseSha}..${targetHeadSha}`,
      ],
      15_000,
    );
    if (Option.isNone(logOpt) || logOpt.value.exitCode !== 0) return null;
    const logRaw = logOpt.value.stdout.trim();
    if (!logRaw) {
      return {
        headSha: baseSha,
        commits: [],
        totalAvailable: 0,
        truncated: false,
        localGit: true,
      };
    }

    const allLines = logRaw.split("\n");
    const totalAvailable = allLines.length;
    const lines = allLines.slice(0, maxCommits);
    const commits: Array<UpstreamCommit> = [];

    for (const line of lines) {
      const [sha, subject, author, authoredAt] = line.split("\x1f");
      if (!sha) continue;
      const diffOpt = yield* runGit(
        repoRoot,
        [
          "diff-tree",
          "--no-commit-id",
          "--name-only",
          "--no-renames",
          "-r",
          "-m",
          "--first-parent",
          "-z",
          sha,
        ],
        10_000,
      );
      if (Option.isNone(diffOpt) || diffOpt.value.exitCode !== 0) return null;
      const files = diffOpt.value.stdout.split("\0").filter((entry) => entry.length > 0);
      commits.push({
        sha,
        subject: subject ?? "",
        ...(author ? { author } : {}),
        ...(authoredAt ? { authoredAt } : {}),
        files,
      });
    }

    const headSha = commits.at(-1)?.sha ?? baseSha;
    return {
      headSha,
      commits,
      totalAvailable,
      truncated: commits.length < totalAvailable,
      localGit: true,
    };
  }).pipe(Effect.orElseSucceed(() => null));
});

const fetchGitHubJson = Effect.fn("UpstreamT3Port.fetchGitHubJson")(function* (
  url: string,
  token: string | undefined,
) {
  const client = yield* HttpClient.HttpClient;
  let request = HttpClientRequest.get(url).pipe(
    HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    HttpClientRequest.setHeader("User-Agent", "wrapper-run-upstream-t3-port"),
  );
  if (token) {
    request = HttpClientRequest.bearerToken(request, token);
  }
  const response = yield* client.execute(request).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "github-request",
          detail: `Request failed for ${url}`,
          cause,
        }),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    return yield* new UpstreamPortScanError({
      operation: "github-response",
      detail: `GitHub API ${response.status} for ${url}: ${body}`,
    });
  }
  const json = yield* response.json.pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "github-json",
          detail: `Failed to parse JSON for ${url}`,
          cause,
        }),
    ),
  );
  const nextUrl = parseNextLinkUrl(response.headers.link);
  return { json, nextUrl };
});

const fetchCommitFilesViaGitHubApi = Effect.fn("UpstreamT3Port.fetchCommitFilesViaGitHubApi")(
  function* (upstreamRepo: string, sha: string, token: string | undefined) {
    const files = new Set<string>();
    let nextUrl: string | undefined =
      `https://api.github.com/repos/${upstreamRepo}/commits/${encodeURIComponent(sha)}?per_page=100`;

    while (nextUrl !== undefined) {
      const page: { readonly json: unknown; readonly nextUrl: string | undefined } =
        yield* fetchGitHubJson(nextUrl, token);
      const detail = yield* decodeCommitDetail(page.json).pipe(
        Effect.mapError(
          (cause) =>
            new UpstreamPortScanError({
              operation: "decode-commit",
              detail: `Invalid commit payload for ${sha}`,
              cause,
            }),
        ),
      );
      for (const file of detail.files ?? []) {
        if (file.previous_filename) files.add(file.previous_filename);
        files.add(file.filename);
      }
      nextUrl = page.nextUrl;
    }

    return [...files];
  },
);

const fetchViaGitHubApi = Effect.fn("UpstreamT3Port.fetchViaGitHubApi")(function* (
  upstreamRepo: string,
  baseSha: string,
  headRef: string,
  maxCommits: number,
): Effect.fn.Return<FetchedCommits, UpstreamPortScanError, HttpClient.HttpClient> {
  const githubToken = yield* Config.option(Config.String("GITHUB_TOKEN")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const ghToken = yield* Config.option(Config.String("GH_TOKEN")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const token = Option.getOrUndefined(githubToken) ?? Option.getOrUndefined(ghToken);

  let nextUrl: string | undefined =
    `https://api.github.com/repos/${upstreamRepo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headRef)}?per_page=100`;
  let totalAvailable = 0;
  const rawCommits: Array<(typeof GitHubCompareResponseSchema.Type.commits)[number]> = [];

  while (nextUrl !== undefined && rawCommits.length < maxCommits) {
    const page: { readonly json: unknown; readonly nextUrl: string | undefined } =
      yield* fetchGitHubJson(nextUrl, token);
    const compare = yield* decodeCompareResponse(page.json).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamPortScanError({
            operation: "decode-compare",
            detail: `Invalid compare payload for ${baseSha}...${headRef}`,
            cause,
          }),
      ),
    );
    if (totalAvailable === 0) {
      totalAvailable = compare.total_commits ?? compare.commits.length;
    }
    rawCommits.push(...compare.commits);
    nextUrl = page.nextUrl;
  }

  const selected = rawCommits.slice(0, maxCommits);
  const headSha = selected.at(-1)?.sha ?? baseSha;
  const commits: Array<UpstreamCommit> = [];

  for (const entry of selected) {
    const files = yield* fetchCommitFilesViaGitHubApi(upstreamRepo, entry.sha, token);
    const subject = entry.commit.message.split("\n")[0] ?? "";
    const author = entry.commit.author?.name;
    const authoredAt = entry.commit.author?.date;
    commits.push({
      sha: entry.sha,
      subject,
      url: entry.html_url,
      ...(author ? { author } : {}),
      ...(authoredAt ? { authoredAt } : {}),
      files,
    });
  }

  return {
    headSha,
    commits,
    totalAvailable: Math.max(totalAvailable, commits.length),
    truncated: commits.length < totalAvailable,
    localGit: false,
  };
});

const resolveUniqueReportPath = Effect.fn("UpstreamT3Port.resolveUniqueReportPath")(function* (
  runsDir: string,
  dateStamp: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const firstPath = path.join(runsDir, `${dateStamp}.md`);
  const firstExists = yield* fs.exists(firstPath).pipe(Effect.orElseSucceed(() => false));
  if (!firstExists) return firstPath;

  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = path.join(runsDir, `${dateStamp}-${suffix}.md`);
    const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return candidate;
  }
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  return path.join(runsDir, `${dateStamp}-${nowMs}.md`);
});

const recordRun = Effect.fn("UpstreamT3Port.recordRun")(function* (
  repoRoot: string,
  report: PortRunReport,
  markdown: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statePath = path.join(repoRoot, "docs/upstream-ports/state.json");
  const logPath = path.join(repoRoot, "docs/upstream-ports/log.jsonl");
  const runsDir = path.join(repoRoot, "docs/upstream-ports/runs");

  yield* fs.makeDirectory(runsDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "create-runs-dir",
          detail: runsDir,
          cause,
        }),
    ),
  );
  const dateStamp = report.generatedAt.slice(0, 10);
  const reportPath = yield* resolveUniqueReportPath(runsDir, dateStamp);
  yield* fs.writeFileString(reportPath, markdown).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "write-report",
          detail: reportPath,
          cause,
        }),
    ),
  );

  const logEntry = {
    generatedAt: report.generatedAt,
    upstreamRepo: report.upstreamRepo,
    upstreamBranch: report.upstreamBranch,
    baseSha: report.baseSha,
    headSha: report.headSha,
    reportFile: path.relative(repoRoot, reportPath).replaceAll("\\", "/"),
    totalCommits: report.commits.length,
    ...(report.totalAvailable !== undefined ? { totalAvailable: report.totalAvailable } : {}),
    ...(report.truncated !== undefined ? { truncated: report.truncated } : {}),
    portCandidates: report.commits
      .filter((c) => c.classification.recommendedAction === "port-pr")
      .map((c) => ({
        sha: c.sha,
        subject: c.subject,
        risk: c.classification.risk,
        ...(c.cleanApply !== undefined ? { cleanApply: c.cleanApply } : {}),
      })),
    reviewCandidates: report.commits
      .filter((c) => c.classification.recommendedAction === "review-pr")
      .map((c) => ({
        sha: c.sha,
        subject: c.subject,
        risk: c.classification.risk,
        touchesProvider: c.classification.touchesProvider,
        reasons: c.classification.reasons,
        ...(c.cleanApply !== undefined ? { cleanApply: c.cleanApply } : {}),
      })),
    skippedCount: report.commits.filter((c) => c.classification.recommendedAction === "skip")
      .length,
  };
  const encodedLogLine = yield* encodeCompactJson(logEntry).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "encode-log",
          detail: logPath,
          cause,
        }),
    ),
  );
  yield* fs.writeFileString(logPath, `${encodedLogLine}\n`, { flag: "a" }).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "append-log",
          detail: logPath,
          cause,
        }),
    ),
  );

  const nextState: PortState = {
    upstreamRepo: report.upstreamRepo,
    upstreamBranch: report.upstreamBranch,
    lastReviewedSha: report.headSha,
    updatedAt: report.generatedAt,
  };
  const encodedState = yield* encodePrettyJson(nextState).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "encode-state",
          detail: statePath,
          cause,
        }),
    ),
  );
  yield* fs.writeFileString(statePath, `${encodedState}\n`).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "write-state",
          detail: statePath,
          cause,
        }),
    ),
  );
});

export const scanUpstreamCommits = Effect.fn("UpstreamT3Port.scanUpstreamCommits")(function* (
  options: ScanUpstreamOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* path.fromFileUrl(new URL("../..", import.meta.url)).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "resolve-repo-root",
          detail: "Unable to resolve repository root from script URL",
          cause,
        }),
    ),
  );
  const statePath = path.join(repoRoot, "docs/upstream-ports/state.json");
  const stateRaw = yield* fs.readFileString(statePath).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "read-state",
          detail: statePath,
          cause,
        }),
    ),
  );
  const state = yield* decodePortState(stateRaw).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamPortScanError({
          operation: "decode-state",
          detail: statePath,
          cause,
        }),
    ),
  );

  const baseSha = options.baseSha ?? state.lastReviewedSha;
  const headRef = options.headRef ?? state.upstreamBranch;
  const maxCommits = options.maxCommits ?? 500;

  const localResult = yield* tryFetchViaLocalGit(
    repoRoot,
    state.upstreamBranch,
    baseSha,
    headRef,
    maxCommits,
  );
  const fetched =
    localResult ?? (yield* fetchViaGitHubApi(state.upstreamRepo, baseSha, headRef, maxCommits));

  const classifiedCommits = yield* Effect.forEach(
    fetched.commits,
    Effect.fnUntraced(function* (commit) {
      const classified = classifyCommit({
        ...commit,
        url: commit.url ?? `https://github.com/${state.upstreamRepo}/commit/${commit.sha}`,
      });
      if (!fetched.localGit || classified.classification.recommendedAction === "skip") {
        return classified;
      }
      const cleanApply = yield* checkCleanApply(repoRoot, classified.sha);
      return cleanApply === undefined ? classified : { ...classified, cleanApply };
    }),
    { concurrency: 4 },
  );

  const generatedAt = DateTime.formatIso(yield* DateTime.now);
  const report: PortRunReport = {
    upstreamRepo: state.upstreamRepo,
    upstreamBranch: state.upstreamBranch,
    baseSha,
    headSha: fetched.headSha,
    generatedAt,
    totalAvailable: fetched.totalAvailable,
    truncated: fetched.truncated,
    commits: classifiedCommits,
  };

  const markdown = formatPortReportMarkdown(report);
  if (options.recordLog === true) {
    yield* recordRun(repoRoot, report, markdown);
  }

  return { report, markdown };
});

export const scanUpstreamCommand = Command.make(
  "upstream-t3-port-scan",
  {
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit the structured JSON report instead of Markdown."),
      Flag.withDefault(false),
    ),
    markdown: Flag.Boolean("markdown").pipe(
      Flag.withDescription("Emit the Markdown report (default)."),
      Flag.withDefault(false),
    ),
    base: Flag.String("base").pipe(
      Flag.withDescription("Override the base commit SHA instead of reading state.json."),
      Flag.optional,
    ),
    head: Flag.String("head").pipe(
      Flag.withDescription("Override the upstream head ref or SHA."),
      Flag.optional,
    ),
    max: Flag.String("max").pipe(
      Flag.withSchema(MaxCommitsSchema),
      Flag.withDescription("Maximum upstream commits to scan in one batch."),
      Flag.withDefault(500),
    ),
    recordLog: Flag.Boolean("record-log").pipe(
      Flag.withDescription(
        "Append to docs/upstream-ports/log.jsonl, write a run report, and advance state.json.",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ json, base, head, max, recordLog }) =>
    Effect.gen(function* () {
      const { report, markdown } = yield* scanUpstreamCommits({
        baseSha: Option.getOrUndefined(base),
        headRef: Option.getOrUndefined(head),
        maxCommits: max,
        recordLog,
      });
      if (json) {
        const renderedJson = yield* encodePrettyJson(report).pipe(
          Effect.mapError(
            (cause) =>
              new UpstreamPortScanError({
                operation: "encode-report",
                detail: "Failed to encode JSON report",
                cause,
              }),
          ),
        );
        yield* Console.log(renderedJson);
        return;
      }
      yield* Console.log(markdown.trimEnd());
    }),
).pipe(Command.withDescription("Scan upstream pingdotgg/t3code commits and classify port risk."));

if (import.meta.main) {
  Command.run(scanUpstreamCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
