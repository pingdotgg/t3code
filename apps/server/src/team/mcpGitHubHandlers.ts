import { OrchestratorMcpFailure, McpCapabilityUnavailableError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as GitHubRest from "@t3tools/source-control-github/server/GitHubRest";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  githubHost,
  resolveTeamTurnGitHubCredential,
  withTeamTurnGitHubCredential,
} from "./mcpGitHubAccess.ts";
import { TeamGitHubToolkit } from "./mcpGitHubTools.ts";
const Viewer = Schema.fromJsonString(
  Schema.Struct({
    login: Schema.String,
    name: Schema.NullOr(Schema.String),
    email: Schema.NullOr(Schema.String),
  }),
);
const SearchResponse = Schema.fromJsonString(
  Schema.Struct({
    total_count: Schema.Number,
    items: Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        state: Schema.String,
        html_url: Schema.String,
        updated_at: Schema.String,
        repository_url: Schema.String,
        user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
        labels: Schema.Array(Schema.Struct({ name: Schema.String })),
        pull_request: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  }),
);
const decodeViewer = Schema.decodeEffect(Viewer);
const decodeSearch = Schema.decodeEffect(SearchResponse);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const isCapabilityFailure = Schema.is(McpCapabilityUnavailableError);
const failed = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "GitHub request failed. Check github_status and your GitHub access.",
  });
const make = Effect.gen(function* () {
  const services = yield* Effect.all({
    http: Effect.serviceOption(HttpClient.HttpClient),
    flags: Effect.serviceOption(FeatureFlags.FeatureFlags),
    host: Effect.serviceOption(SourceControlHost.SourceControlHost),
    limits: Effect.serviceOption(SourceControlRateLimit.SourceControlRateLimit),
  });
  const existing = yield* Effect.serviceOption(GitHubRest.GitHubRest);
  const api = Option.isSome(existing)
    ? existing
    : Option.isSome(services.http) &&
        Option.isSome(services.flags) &&
        Option.isSome(services.host) &&
        Option.isSome(services.limits)
      ? Option.some(
          Context.get(
            yield* Layer.build(GitHubRest.layerWithDependencies).pipe(
              Effect.provideService(HttpClient.HttpClient, services.http.value),
              Effect.provideService(FeatureFlags.FeatureFlags, services.flags.value),
              Effect.provideService(SourceControlHost.SourceControlHost, services.host.value),
              Effect.provideService(
                SourceControlRateLimit.SourceControlRateLimit,
                services.limits.value,
              ),
            ),
            GitHubRest.GitHubRest,
          ),
        )
      : Option.none();
  const rest = Effect.fn("TeamGitHubMcp.rest")(function* (input: GitHubRest.GitHubRestInput) {
    if (Option.isNone(api)) return yield* failed();
    return yield* api.value.rest(input);
  });
  const threadRepository = Effect.fn("TeamGitHubMcp.threadRepository")(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) return null;
    const engine = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
    const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
    if (Option.isNone(engine) || Option.isNone(projects)) return null;
    const thread = yield* engine.value
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread === null) return null;
    const project = (yield* projects.value.listShells().pipe(Effect.orElseSucceed(() => []))).find(
      (p) => p.id === thread.projectId,
    );
    const identity = project?.repositoryIdentity;
    if (
      identity?.provider !== "github" ||
      identity.owner === undefined ||
      identity.name === undefined
    )
      return null;
    const host = builtInSourceControlDefinitions.changeRequestHost(identity, identity.provider);
    return host === null ? null : { host, repository: `${identity.owner}/${identity.name}` };
  });
  return {
    github_status: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("pull-requests");
        const team = yield* resolveTeamTurnGitHubCredential();
        if (team !== null) {
          const cred = team.credential;
          return {
            connected: cred !== null,
            authMethod: cred?.authMethod ?? null,
            authorKind: team.authorKind,
            login: cred?.githubLogin ?? null,
            name: cred?.githubName ?? null,
            email: cred?.githubEmail ?? null,
            host: cred === null ? null : githubHost(cred.apiBaseUrl),
            needsReconnect: team.needsReconnect,
            hint: cred === null ? team.hint : null,
          };
        }
        const host = input.host ?? (yield* threadRepository())?.host ?? "github.com";
        const viewer = yield* rest({ host, operation: "github_status", path: "user" }).pipe(
          Effect.flatMap((r) => decodeViewer(r.body)),
          Effect.option,
        );
        return {
          connected: Option.isSome(viewer),
          authMethod: Option.isSome(viewer) ? "personal" : null,
          authorKind: "personal",
          login: Option.getOrUndefined(viewer)?.login ?? null,
          name: Option.getOrUndefined(viewer)?.name ?? null,
          email: Option.getOrUndefined(viewer)?.email ?? null,
          host,
          needsReconnect: false,
          hint: Option.isSome(viewer) ? null : "Connect GitHub in Settings → Providers & GitHub.",
        };
      }),
    ),
    github_search: McpToolAccess.reads((input) =>
      withTeamTurnGitHubCredential(
        Effect.gen(function* () {
          yield* McpInvocationContext.requireMcpCapability("pull-requests");
          const team = yield* resolveTeamTurnGitHubCredential();
          const repo = yield* threadRepository();
          const host =
            team?.credential == null
              ? (repo?.host ?? "github.com")
              : githubHost(team.credential.apiBaseUrl);
          const query = [input.query];
          if (input.kind !== undefined && input.kind !== "all") query.push(`is:${input.kind}`);
          if (input.state !== undefined && input.state !== "all") query.push(`is:${input.state}`);
          const repository =
            input.repository ??
            (/\b(?:repo|org|user):/.test(input.query) ? undefined : repo?.repository);
          if (repository !== undefined) query.push(`repo:${repository}`);
          const params = new URLSearchParams({
            q: query.join(" "),
            per_page: String(input.limit ?? 20),
            page: String(input.page ?? 1),
          });
          const answer = yield* rest({
            host,
            operation: "github_search",
            path: `search/issues?${params}`,
          });
          const decoded = yield* decodeSearch(answer.body);
          return {
            totalCount: decoded.total_count,
            results: decoded.items.map((item) => ({
              kind: item.pull_request === undefined ? ("issue" as const) : ("pr" as const),
              number: item.number,
              repository: item.repository_url.split("/repos/").at(-1) ?? "",
              title: item.title,
              state: item.state,
              author: item.user?.login ?? null,
              labels: item.labels.map((l) => l.name),
              url: item.html_url,
              updatedAt: item.updated_at,
            })),
          };
        }),
      ).pipe(
        Effect.mapError((cause) =>
          isMcpFailure(cause) || isCapabilityFailure(cause) ? cause : failed(),
        ),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof TeamGitHubToolkit.tools>;
});
export const layer = McpToolAccess.toLayer(TeamGitHubToolkit, make);
