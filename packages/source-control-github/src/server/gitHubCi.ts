import {
  SourceControlProviderError,
  SourceControlProviderKind,
  type CiJob,
} from "@t3tools/contracts";
import type * as Provider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Effect from "effect/Effect";
import * as Cache from "effect/Cache";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";

const Run = Schema.Struct({
  id: Schema.Number,
  workflow_id: Schema.Number,
  name: Schema.NullOr(Schema.String),
  event: Schema.String,
  head_sha: Schema.String,
  head_branch: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  run_attempt: Schema.Number,
});
const Job = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  html_url: Schema.NullOr(Schema.String),
});
const RunsPage = Schema.Struct({ total_count: Schema.Number, workflow_runs: Schema.Array(Run) });
const JobsPage = Schema.Struct({ total_count: Schema.Number, jobs: Schema.Array(Job) });

const decodeBranch = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ commit: Schema.Struct({ sha: Schema.String }) })),
);
const decodeRuns = Schema.decodeEffect(Schema.fromJsonString(RunsPage));
const decodeJobs = Schema.decodeEffect(Schema.fromJsonString(JobsPage));
const isProviderError = Schema.is(SourceControlProviderError);

const status = (item: { status: string; conclusion: string | null }) =>
  item.status !== "completed"
    ? item.status === "in_progress"
      ? "running"
      : "pending"
    : item.conclusion === "success" || item.conclusion === "neutral"
      ? "success"
      : item.conclusion === "cancelled"
        ? "canceled"
        : item.conclusion === "skipped"
          ? "skipped"
          : "failed";

export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const validators = yield* Cache.make({
    capacity: 256,
    timeToLive: "1 hour",
    lookup: (_key: string) => Effect.succeed(Option.none<GitHubRest.GitHubRestResponse>()),
  });
  const root = (repository: string) =>
    `repos/${repository.split("/").map(encodeURIComponent).join("/")}`;
  const request = Effect.fn("GitHubCi.request")(function* (
    input: { cwd: string; host: string; repository: string },
    path: string,
    method: "GET" | "POST" = "GET",
  ) {
    const cacheable = method === "GET" && !path.endsWith("/logs");
    const credential = yield* api.credential(input.host);
    const key = `${credential.fingerprint}\0${input.host}\0${input.repository}\0${path}`;
    const previous = cacheable ? yield* Cache.get(validators, key) : Option.none();
    const response = yield* api
      .rest({
        host: input.host,
        operation: "ci",
        path: `${root(input.repository)}/${path}`,
        method,
        ...(Option.isSome(previous) && previous.value.headers.etag
          ? { ifNoneMatch: previous.value.headers.etag }
          : {}),
      })
      .pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: input.host,
          token: credential.token,
          credentialFingerprint: credential.fingerprint,
        }),
      );
    if (response.status === 304 && Option.isSome(previous)) {
      yield* Cache.set(validators, key, previous);
      return previous.value;
    }
    if (response.truncated)
      return yield* new SourceControlProviderError({
        provider: SourceControlProviderKind.make("github"),
        operation: "ci",
        cwd: input.cwd,
        detail: "GitHub's CI response exceeded the output limit; recovery was not attempted.",
      });
    if (cacheable) {
      if (response.headers.etag) yield* Cache.set(validators, key, Option.some(response));
      else yield* Cache.invalidate(validators, key);
    }
    return response;
  });
  const operations: NonNullable<Provider.SourceControlProvider["Service"]["ci"]> = {
    read: Effect.fn("GitHubCi.read")(
      function* (input) {
        const branch = yield* request(input, `branches/${encodeURIComponent(input.branch)}`).pipe(
          Effect.flatMap((response) => decodeBranch(response.body)),
          Effect.catchTags({ GitHubApiNotFoundError: () => Effect.succeed(null) }),
        );
        if (branch === null || branch.commit.sha !== input.sha)
          return { current: false, pipeline: null };
        const runs: (typeof Run.Type)[] = [];
        for (let page = 1; ; page++) {
          const reply = yield* request(
            input,
            `actions/runs?head_sha=${encodeURIComponent(input.sha)}&branch=${encodeURIComponent(input.branch)}&per_page=100&page=${page}`,
          );
          const batch = yield* decodeRuns(reply.body);
          runs.push(...batch.workflow_runs);
          if (runs.length >= batch.total_count) break;
          if (batch.workflow_runs.length === 0 || page >= 10)
            return yield* new SourceControlProviderError({
              provider: SourceControlProviderKind.make("github"),
              cwd: input.cwd,
              operation: "ci",
              detail:
                "GitHub did not return every matching workflow run; CI tracking cannot establish a result.",
            });
        }
        const latest = new Map<string, typeof Run.Type>();
        for (const run of runs) {
          if (run.head_sha !== input.sha || run.head_branch !== input.branch) continue;
          const key = `${run.workflow_id}:${run.event}`;
          if ((latest.get(key)?.id ?? 0) < run.id) latest.set(key, run);
        }
        const selected = [...latest.values()].toSorted((a, b) => a.id - b.id);
        if (selected.length === 0) return { current: true, pipeline: null };
        const jobs: CiJob[] = [];
        for (const run of selected) {
          let count = 0;
          for (let page = 1; ; page++) {
            const reply = yield* request(
              input,
              `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
            );
            const batch = yield* decodeJobs(reply.body);
            jobs.push(
              ...batch.jobs.map((job) => ({
                id: String(job.id),
                name: `${run.name ?? "Workflow"} / ${job.name}`,
                status: status(job),
                url: job.html_url,
                allowFailure: false,
              })),
            );
            count += batch.jobs.length;
            if (count >= batch.total_count) break;
            if (batch.jobs.length === 0 || page >= 10)
              return yield* new SourceControlProviderError({
                provider: SourceControlProviderKind.make("github"),
                cwd: input.cwd,
                operation: "ci",
                detail: "GitHub did not return every workflow job; recovery was not attempted.",
              });
          }
        }
        const states = selected.map(status);
        const pipelineStatus =
          states.includes("running") || states.includes("pending")
            ? "running"
            : states.includes("failed")
              ? "failed"
              : states.includes("canceled")
                ? "canceled"
                : states.every((value) => value === "skipped")
                  ? "skipped"
                  : "success";
        return {
          current: true,
          pipeline: {
            id: selected.map((run) => `${run.id}:${run.run_attempt}`).join(","),
            sha: input.sha,
            status: pipelineStatus,
            url:
              selected.length === 1
                ? selected[0]!.html_url
                : `https://${input.host}/${input.repository}/commit/${input.sha}/checks`,
            jobs,
          },
        };
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("github"),
                cwd: input.cwd,
                operation: "ci",
                detail: "GitHub CI could not be read.",
                cause,
              }),
          ),
        ),
    ),
    trace: Effect.fn("GitHubCi.trace")(
      function* (input) {
        const reply = yield* request(input, `actions/jobs/${encodeURIComponent(input.jobId)}/logs`);
        return reply.body;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("github"),
                cwd: input.cwd,
                operation: "ci",
                detail: "GitHub job logs could not be read.",
                cause,
              }),
          ),
        ),
    ),
    run: Effect.fn("GitHubCi.run")(
      function* (input) {
        if (input.action === "play-job")
          return yield* new SourceControlProviderError({
            provider: SourceControlProviderKind.make("github"),
            cwd: input.cwd,
            operation: "ci",
            detail:
              "GitHub Actions does not support starting GitLab manual jobs. Use retry-job recovery rules.",
          });
        yield* request(input, `actions/jobs/${encodeURIComponent(input.jobId)}/rerun`, "POST");
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderError(cause)
              ? cause
              : new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  cwd: input.cwd,
                  operation: "ci",
                  detail: "GitHub job could not be retried.",
                  cause,
                }),
          ),
        ),
    ),
  };
  return operations;
});
