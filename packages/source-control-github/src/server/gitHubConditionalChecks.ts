import * as Clock from "effect/Clock";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import type { PullRequestChecks } from "@t3tools/contracts/pullRequest";

import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import type { GitHubPullRequestDetail } from "./gitHubPullRequestJson.ts";
import type { GitHubPullRequestApiError } from "./GitHubPullRequestApi.ts";
import type { ProviderRepositoryRef } from "@t3tools/source-control-core/server/PullRequestProvider";

const HeadSchema = Schema.Struct({
  head: Schema.Struct({
    sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)),
    // Null once the fork a pull request came from has been deleted.
    repo: Schema.NullOr(Schema.Struct({ id: PositiveInt })),
  }),
  base: Schema.Struct({ repo: Schema.Struct({ id: PositiveInt }) }),
});
const decodeHead = Schema.decodeUnknownEffect(Schema.fromJsonString(HeadSchema));

class ChecksUnavailable extends Schema.TaggedError<ChecksUnavailable>()("ChecksUnavailable", {}) {}

const WorkflowRunSchema = Schema.Struct({
  pull_requests: Schema.optional(Schema.Array(Schema.Struct({ number: Schema.Int }))),
  id: Schema.Int,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeWorkflowRuns = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ workflow_runs: Schema.Array(WorkflowRunSchema) })),
);

export type KnownWorkflowRun = typeof WorkflowRunSchema.Type;

export const KnownWorkflowRuns = Context.Reference<{
  readonly headSha: string;
  readonly runs: ReadonlyArray<KnownWorkflowRun>;
} | null>("@t3tools/source-control-github/server/gitHubConditionalChecks/KnownWorkflowRuns", {
  defaultValue: () => null,
});

type Validator = {
  etag: string | undefined;
  next: boolean;
  workflowRuns?: Option.Option<ReadonlyArray<KnownWorkflowRun>>;
};

const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

export const makeChecksRevalidator = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const entries = yield* Cache.makeWith(
    (_key: string) =>
      Effect.sync(() => ({
        gate: Semaphore.makeUnsafe(1),
        validators: new Map<string, Validator>(),
        head: null as typeof HeadSchema.Type | null,
        value: null as PullRequestChecks | null,
        readAt: 0,
        supported: true,
      })),
    { capacity: 128, timeToLive: () => "30 minutes" },
  );
  return (
    input: ProviderRepositoryRef & { readonly number: number },
    read: Effect.Effect<
      Pick<GitHubPullRequestDetail, "state" | "checks" | "headSha"> & {
        baseBranch?: string;
        workflowApprovalsRequired?: number;
        checksMergeSha?: string;
      },
      GitHubPullRequestApiError
    >,
  ) =>
    Effect.gen(function* () {
      const credential = yield* GitHubRequestPolicy.PinnedGitHubCredential;
      if (credential === null) return yield* read;
      const key = `${credential.credentialFingerprint}\0${input.host}\0${input.repository}\0${input.number}`;
      const entry = yield* Cache.get(entries, key);
      return yield* entry.gate.withPermit(
        Effect.gen(function* () {
          if (!entry.supported) return yield* read;
          const fail = (status: number) =>
            new GitHubRequestPolicy.GitHubApiResponseError({
              host: input.host,
              operation: "revalidateChecks",
              status,
            });
          const get = Effect.fn("gitHubConditionalChecks.get")(function* (
            endpoint: string,
            kind?: "head" | "runs",
          ) {
            const previous = entry.validators.get(endpoint);
            const response = yield* api
              .rest({
                host: input.host,
                operation: "revalidateChecks",
                path: endpoint,
                ...(previous?.etag ? { ifNoneMatch: previous.etag } : {}),
              })
              .pipe(
                Effect.catchTags({
                  GitHubApiNotFoundError: () =>
                    Effect.sync(() => {
                      entry.supported = false;
                      return null;
                    }),
                  GitHubApiResponseError: (error) =>
                    Effect.sync(() => {
                      entry.supported &&= !UNSUPPORTED_STATUSES.has(error.status);
                      return null;
                    }),
                }),
              );
            if (response === null) {
              entry.value = null;
              return null;
            }
            if (response.status === 304 && previous) return previous.next;
            if (response.status !== 200 || response.truncated) {
              return yield* fail(response.status);
            }
            entry.value = null;
            if (kind === "head") {
              const decoded = yield* decodeHead(response.body).pipe(
                Effect.mapError(() => fail(response.status)),
              );
              if (entry.head?.head.sha !== decoded.head.sha) entry.validators.clear();
              entry.head = decoded;
            }
            const validator: Validator = {
              etag: response.headers["etag"]?.trim(),
              next: /rel="next"/.test(response.headers["link"] ?? ""),
              ...(kind === "runs"
                ? {
                    workflowRuns: Option.map(
                      decodeWorkflowRuns(response.body),
                      (decoded) => decoded.workflow_runs,
                    ),
                  }
                : {}),
            };
            entry.validators.set(endpoint, validator);
            return validator.next;
          });
          const root = `repos/${input.repository}`;
          if ((yield* get(`${root}/pulls/${input.number}`, "head")) === null) return yield* read;
          const head = entry.head;
          if (head === null) return yield* fail(200);
          const runsEndpoint = `${root}/actions/runs?head_sha=${head.head.sha}&event=pull_request`;
          const endpoints = [
            `${root}/commits/${head.head.sha}/check-runs?filter=all`,
            `${root}/commits/${head.head.sha}/status`,
            runsEndpoint,
          ];
          const runPages: Array<string> = [];
          // Each endpoint has its own cursor; only pages within one endpoint depend on each other.
          // An unavailable endpoint interrupts the others so the fallback read starts at once.
          const available = yield* Effect.forEach(
            endpoints,
            Effect.fn("gitHubConditionalChecks.revalidateEndpoint")(function* (endpoint) {
              for (let page = 1; ; page++) {
                if (page > 100) return yield* fail(200);
                const paged = `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
                const next = yield* get(paged, endpoint === runsEndpoint ? "runs" : undefined);
                if (next === null) return yield* new ChecksUnavailable();
                if (endpoint === runsEndpoint) runPages.push(paged);
                if (!next) return;
              }
            }),
            { concurrency: 3, discard: true },
          ).pipe(
            Effect.as(true),
            Effect.catchTags({ ChecksUnavailable: () => Effect.succeed(false) }),
          );
          if (!available) return yield* read;
          const now = yield* Clock.currentTimeMillis;
          if (entry.value !== null && now - entry.readAt < 5 * 60_000) return entry.value;
          const pages = runPages.map(
            (endpoint) => entry.validators.get(endpoint)?.workflowRuns ?? Option.none(),
          );
          const known = pages.every(Option.isSome)
            ? {
                headSha: head.head.sha,
                runs: pages.flatMap((page) => (Option.isSome(page) ? page.value : [])),
              }
            : null;
          const fresh = yield* read.pipe(Effect.provideService(KnownWorkflowRuns, known));
          const value = {
            state: fresh.state,
            checks: fresh.checks,
            ...(fresh.headSha == null ? {} : { headSha: fresh.headSha }),
            ...(fresh.baseBranch === undefined ? {} : { baseBranch: fresh.baseBranch }),
            ...(fresh.workflowApprovalsRequired === undefined
              ? {}
              : { workflowApprovalsRequired: fresh.workflowApprovalsRequired }),
          };
          // The validators above only describe the head, not a test merge commit's checks.
          entry.value =
            fresh.checksMergeSha === undefined &&
            fresh.workflowApprovalsRequired !== undefined &&
            fresh.headSha === head.head.sha
              ? value
              : null;
          entry.readAt = now;
          return value;
        }),
      );
    });
});
