import { GitHubActionsReadError, IsoDateTime, PositiveInt } from "@t3tools/contracts";
import { tailLogLines } from "@t3tools/source-control-core/server/PullRequestProvider";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeUtil from "node:util";

import type { GitHubApiError } from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

const JOB_LOG_MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const JOB_LOG_TAIL_LINES = 250;
const Url = Schema.String.check(Schema.isPattern(/^https?:\/\/./i));
const decodeRuns = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      workflow_runs: Schema.Array(
        Schema.Struct({
          id: PositiveInt,
          run_number: PositiveInt,
          run_attempt: Schema.optionalKey(PositiveInt),
          name: Schema.NullOr(Schema.String),
          head_branch: Schema.NullOr(Schema.String),
          head_sha: Schema.String,
          pull_requests: Schema.optionalKey(
            Schema.NullOr(Schema.Array(Schema.Struct({ number: PositiveInt }))),
          ),
          status: Schema.String,
          conclusion: Schema.NullOr(Schema.String),
          created_at: IsoDateTime,
          html_url: Url,
        }),
      ),
    }),
  ),
);

const decodeJobs = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      jobs: Schema.Array(
        Schema.Struct({
          id: PositiveInt,
          name: Schema.String,
          status: Schema.String,
          conclusion: Schema.NullOr(Schema.String),
          started_at: Schema.NullOr(IsoDateTime),
          completed_at: Schema.NullOr(IsoDateTime),
          html_url: Schema.NullOr(Url),
        }),
      ),
    }),
  ),
);

function readError(error: GitHubApiError): GitHubActionsReadError {
  switch (error._tag) {
    case "GitHubCliMissingError":
    case "GitHubNotSignedInError":
    case "GitHubApiAuthenticationError":
      return new GitHubActionsReadError({ reason: "sign-in", cause: error });
    case "GitHubApiNotFoundError":
    case "GitHubHostDisabledError":
      return new GitHubActionsReadError({ reason: "access", cause: error });
    case "GitHubApiResponseError":
      return new GitHubActionsReadError({
        reason: error.status === 403 ? "access" : "request",
        cause: error,
      });
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return new GitHubActionsReadError({ reason: "rate-limited", cause: error });
    default:
      return new GitHubActionsReadError({ reason: "request", cause: error });
  }
}

export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;

  const actionsPath = Effect.fn("GitHubActions.actionsPath")(function* (
    repository: string,
    endpoint: string,
  ) {
    const parts = repository.split("/");
    if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === "..")) {
      return yield* new GitHubActionsReadError({ reason: "unsupported" });
    }
    return `repos/${parts.map(encodeURIComponent).join("/")}/actions/${endpoint}`;
  });

  const readPage = Effect.fn("GitHubActions.readPage")(function* (input: {
    readonly host: string;
    readonly repository: string;
    readonly endpoint: string;
    readonly page?: number;
    readonly branch?: string;
    readonly status?: string;
  }) {
    const path = yield* actionsPath(input.repository, input.endpoint);
    const page = input.page ?? 1;
    const query = new URLSearchParams({ per_page: "25", page: String(page) });
    if (input.branch !== undefined) query.set("branch", input.branch);
    if (input.status !== undefined) query.set("status", input.status);
    const response = yield* api
      .rest({
        host: input.host,
        operation: "readGitHubActionsPage",
        path: `${path}?${query}`,
        allowReserve: false,
      })
      .pipe(Effect.mapError(readError));
    if (response.truncated) return yield* new GitHubActionsReadError({ reason: "request" });
    return {
      body: response.body,
      nextPage: /;\s*rel="next"/u.test(response.headers.link ?? "") ? page + 1 : null,
    };
  });

  return {
    listRuns: Effect.fn("GitHubActions.listRuns")(function* (input) {
      const page = yield* readPage({ ...input, endpoint: "runs" });
      const response = yield* decodeRuns(page.body).pipe(
        Effect.mapError((cause) => new GitHubActionsReadError({ reason: "request", cause })),
      );
      return {
        repository: input.repository,
        nextPage: page.nextPage,
        runs: response.workflow_runs.map((run) => ({
          id: run.id,
          number: run.run_number,
          attempt: run.run_attempt ?? 1,
          name: run.name ?? "",
          branch: run.head_branch,
          commit: run.head_sha,
          pullRequests: run.pull_requests?.map((pr) => pr.number) ?? [],
          status: run.status,
          conclusion: run.conclusion,
          createdAt: run.created_at,
          url: run.html_url,
        })),
      };
    }),
    listJobs: Effect.fn("GitHubActions.listJobs")(function* (input) {
      const page = yield* readPage({
        ...input,
        endpoint: `runs/${input.runId}/attempts/${input.attempt}/jobs`,
      });
      const response = yield* decodeJobs(page.body).pipe(
        Effect.mapError((cause) => new GitHubActionsReadError({ reason: "request", cause })),
      );
      return {
        nextPage: page.nextPage,
        jobs: response.jobs.map((job) => ({
          id: job.id,
          name: job.name,
          status: job.status,
          conclusion: job.conclusion,
          startedAt: job.started_at,
          completedAt: job.completed_at,
          url: job.html_url,
        })),
      };
    }),
    readJobLog: Effect.fn("GitHubActions.readJobLog")(function* ({ host, repository, jobId }) {
      const path = yield* actionsPath(repository, `jobs/${jobId}/logs`);
      const response = yield* api
        .rest({
          host,
          path,
          operation: "readGitHubActionsJobLog",
          maxResponseBytes: JOB_LOG_MAX_DOWNLOAD_BYTES,
          stopOnTruncation: true,
          timeout: "60 seconds",
          allowReserve: false,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "GitHubApiNotFoundError" ||
            (error._tag === "GitHubApiResponseError" && error.status === 410)
              ? new GitHubActionsReadError({ reason: "log-unavailable", cause: error })
              : readError(error),
          ),
        );
      const { log, truncated } = tailLogLines(
        NodeUtil.stripVTControlCharacters(response.body).replace(/\r\n?/g, "\n"),
        JOB_LOG_TAIL_LINES,
      );
      return {
        text: log,
        excerpt: response.truncated ? "download-limit" : truncated ? "tail" : "full",
      };
    }),
  } satisfies NonNullable<SourceControlDriverInstance["githubActions"]>;
});
