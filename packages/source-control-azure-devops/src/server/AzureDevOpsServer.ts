import {
  requireSettingsSecretLiteral,
  type PullRequestAction,
  type PullRequestCheck,
  type PullRequestMergeMethod,
  type SourceControlProviderAuth,
} from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { providerAuth } from "@t3tools/source-control-core/server/discovery";
import { sortChecks } from "@t3tools/source-control-core/server/pullRequestChecks";
import { trimOptionalString as trimmed } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import { definition, settings } from "../shared/definition.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import {
  decodeItemContentJson,
  decodeIterationChangesJson,
  decodeIterationsJson,
  decodeLabelsJson,
  decodePolicyChecksJson,
  decodePullRequestJson,
  decodePullRequestListJson,
  decodeThreadsJson,
  type AzureDevOpsChangeEntry,
  type AzureDevOpsRepositoryLocation,
} from "./azureDevOpsPullRequestJson.ts";
import {
  decodeAzureDevOpsPullRequestJson,
  decodeAzureDevOpsPullRequestListJson,
} from "./azureDevOpsPullRequests.ts";

const REQUEST_TIMEOUT = "30 seconds";
/** Discovery waits on every host at once, so one server that stalls must not hold the answer. */
const PROBE_TIMEOUT = "5 seconds";
/** The identity Azure reads as nobody, which clears auto-complete. */
const NO_IDENTITY = "00000000-0000-0000-0000-000000000000";

type CliError = AzureDevOpsCli.AzureDevOpsCliError;
type PullRequestCliError = AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCliError;

/** Where the configured server answers, and for whom. */
interface Endpoint {
  readonly cwd: string;
  /** `{origin}/{collection}`, which every route hangs below. */
  readonly collectionUrl: string;
  readonly accessToken: string;
  readonly apiVersion: string;
}

/** A checkout's repository on the configured server. */
interface Server extends Endpoint {
  readonly project: string;
  readonly repository: string;
  /** The repository's page. Its links are built here: the API may answer on another host. */
  readonly webUrl: string;
  readonly webOrigin: string;
  readonly apiOrigin: string;
}

export class AzureDevOpsServer extends Context.Service<
  AzureDevOpsServer,
  {
    /** Null when no server is configured, so `az` answers for the account instead. */
    readonly probeAuth: Effect.Effect<SourceControlProviderAuth | null>;
  }
>()("@t3tools/source-control-azure-devops/server/AzureDevOpsServer") {}

const ConnectionData = Schema.Struct({
  authenticatedUser: Schema.Struct({
    id: Schema.String,
    providerDisplayName: Schema.optional(Schema.NullOr(Schema.String)),
    properties: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          Account: Schema.optional(
            Schema.NullOr(Schema.Struct({ $value: Schema.optional(Schema.NullOr(Schema.String)) })),
          ),
        }),
      ),
    ),
  }),
});

/** What a completion carries over from the pull request as it stands, as `az` does. */
const PullRequestState = Schema.Struct({
  lastMergeSourceCommit: Schema.optional(Schema.Unknown),
  completionOptions: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});

const decodeConnectionData = decodeJsonResult(ConnectionData);
const decodePullRequestState = decodeJsonResult(PullRequestState);
const decodeId = decodeJsonResult(Schema.Struct({ id: Schema.String }));
const decodeIdentities = decodeJsonResult(
  Schema.Struct({ value: Schema.Array(Schema.Struct({ id: Schema.String })) }),
);
const decodeDefaultBranch = decodeJsonResult(
  Schema.Struct({ defaultBranch: Schema.optional(Schema.NullOr(Schema.String)) }),
);
const decodeRows = decodeJsonResult(Schema.Struct({ value: Schema.Array(Schema.Unknown) }));

/** A listing's rows alone, as `az` prints them and the decoders read them. */
function rows(raw: string): string {
  const page = decodeRows(raw);
  return Result.isSuccess(page) ? JSON.stringify(page.success.value) : raw;
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const ref = (name: string) => (name.startsWith("refs/") ? name : `refs/heads/${name}`);

function failure(cwd: string, status: number, cause: unknown): CliError {
  const fields = {
    operation: "execute" as const,
    command: "az" as const,
    cwd,
    argumentCount: 0,
    cause,
    status,
  };
  // Azure DevOps Services answers a refused token with its sign-in page and 203.
  if (status === 401 || status === 403 || status === 203) {
    return new AzureDevOpsCli.AzureDevOpsCliAuthenticationError(fields);
  }
  if (status === 429) return new AzureDevOpsCli.AzureDevOpsCliRateLimitError(fields);
  if (status === 404) return new AzureDevOpsCli.AzureDevOpsPullRequestNotFoundError(fields);
  return new AzureDevOpsCli.AzureDevOpsCommandFailedError(fields);
}

const read = <A>(
  server: Endpoint,
  operation: string,
  raw: string,
  decode: (raw: string) => Result.Result<A, unknown>,
): Effect.Effect<A, AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError> => {
  const result = decode(raw);
  return Result.isSuccess(result)
    ? Effect.succeed(result.success)
    : Effect.fail(
        new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError({
          command: "az",
          cwd: server.cwd,
          operation,
          cause: result.failure,
        }),
      );
};

const repositoryPath = (server: Server, location?: AzureDevOpsRepositoryLocation) =>
  `${encodeURIComponent(location?.project ?? server.project)}/_apis/git/repositories/${encodeURIComponent(location?.repository ?? server.repository)}`;

const pullRequestPath = (
  server: Server,
  input: { readonly number: number; readonly location?: AzureDevOpsRepositoryLocation },
) => `${repositoryPath(server, input.location)}/pullrequests/${input.number}`;

const linked = <P extends { readonly number: number; readonly url: string }>(
  server: Server,
  pullRequest: P,
): P => ({ ...pullRequest, url: `${server.webUrl}/pullrequest/${pullRequest.number}` });

function actionBody(
  action: PullRequestAction,
  current: {
    readonly viewerId?: string;
    readonly lastMergeSourceCommit?: unknown;
    readonly completionOptions: Record<string, unknown>;
    readonly mergeMethod: PullRequestMergeMethod | undefined;
  },
): Record<string, unknown> {
  switch (action) {
    case "merge":
      return {
        status: "completed",
        lastMergeSourceCommit: current.lastMergeSourceCommit,
        completionOptions: current.completionOptions,
      };
    case "enable-auto-merge":
      return {
        autoCompleteSetBy: { id: current.viewerId },
        ...(current.mergeMethod === undefined
          ? {}
          : { completionOptions: current.completionOptions }),
      };
    case "disable-auto-merge":
      return { autoCompleteSetBy: { id: NO_IDENTITY } };
    case "ready":
      return { isDraft: false };
    case "draft":
      return { isDraft: true };
    case "close":
      return { status: "abandoned" };
    case "reopen":
      return { status: "active" };
    case "update-branch":
      return {};
    case "revert":
    case "approve-workflows":
    case "delete-branch":
      throw new Error(`Azure DevOps pull request action ${action} is unsupported`);
  }
}

const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  // A project keeps its id, which policy evaluations are filed under.
  const projectIds = new Map<string, string>();

  const configured = host.settings.getWithSecrets(definition.kind).pipe(
    Effect.flatMap((all) => {
      const saved = readSourceControlHostSettings(
        settings,
        all.sourceControlHosts[definition.kind],
      );
      const web = URL.parse(saved.url);
      if (web === null || !/^https?:$/u.test(web.protocol)) return Effect.succeed(null);
      const api = URL.parse(saved.apiUrl) ?? web;
      return requireSettingsSecretLiteral(saved.accessToken, all.secretProviders).pipe(
        // A token nobody could read is sent as none, and the server's refusal says to check it.
        Effect.orElseSucceed(() => ""),
        Effect.map((accessToken) => ({
          web,
          api,
          accessToken,
          apiVersion: saved.apiVersion || "7.1",
        })),
      );
    }),
    // Unreadable settings configure no server, so `az` answers as before.
    Effect.orElseSucceed(() => null),
  );

  const primaryRemoteUrl = (cwd: string) =>
    host.git.remotes(cwd).pipe(
      Effect.flatten,
      Effect.map(
        ({ remotes }) => (remotes.find((remote) => remote.isPrimary) ?? remotes[0])?.url ?? null,
      ),
      Effect.orElseSucceed(() => null),
    );

  /** Null for a checkout of any other host, which `az` keeps answering for. */
  const serverFor = Effect.fn("AzureDevOpsServer.serverFor")(function* (input: {
    readonly cwd: string;
    readonly remoteUrl?: string;
  }): Effect.fn.Return<Server | null> {
    const config = yield* configured;
    if (config === null) return null;
    const remoteUrl = input.remoteUrl ?? (yield* primaryRemoteUrl(input.cwd));
    const written =
      remoteUrl === null ? null : parseGitRemoteRepository(remoteUrl, { keepGitSuffix: true });
    const key =
      written === null
        ? null
        : definition.repositoryKeyFromRemote(`${written.host}/${written.path}`);
    const [hostname, ...path] = key?.split("/") ?? [];
    const at = path.lastIndexOf("_git");
    const project = path[at - 1];
    const repository = path[at + 1];
    // The token goes only to the configured server, for `{collection}/{project}/_git/{name}`.
    if (
      hostname !== config.web.hostname ||
      project === undefined ||
      repository === undefined ||
      path.length !== at + 2
    ) {
      return null;
    }
    return {
      cwd: input.cwd,
      collectionUrl: [config.api.origin, ...path.slice(0, at - 1)].join("/"),
      accessToken: config.accessToken,
      apiVersion: config.apiVersion,
      project: decoded(project),
      repository: decoded(repository),
      webUrl: `${config.web.origin}/${path.join("/")}`,
      webOrigin: config.web.origin,
      apiOrigin: config.api.origin,
    };
  });

  const send = (
    server: Endpoint,
    request: {
      readonly method?: "POST" | "PATCH" | "PUT" | "DELETE";
      /** Below the collection. */
      readonly path: string;
      readonly query?: Readonly<Record<string, string>>;
      readonly body?: unknown;
      /** Routes Azure has never taken out of preview refuse a plain version. */
      readonly preview?: boolean;
    },
  ): Effect.Effect<string, CliError> => {
    const unreachable = (cause: unknown) => failure(server.cwd, 0, cause);
    const base = HttpClientRequest.make(request.method ?? "GET")(
      `${server.collectionUrl}/${request.path}`,
      {
        urlParams: Object.entries({
          ...request.query,
          "api-version": request.preview ? `${server.apiVersion}-preview` : server.apiVersion,
        }),
      },
    ).pipe(HttpClientRequest.acceptJson, HttpClientRequest.basicAuth("", server.accessToken));
    // The deadline covers the body too: a server can send its headers and then stall.
    return Effect.gen(function* () {
      const response = yield* httpClient
        .execute(
          request.body === undefined
            ? base
            : base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
        )
        .pipe(Effect.mapError(unreachable));
      const text = yield* response.text.pipe(Effect.mapError(unreachable));
      return response.status >= 200 && response.status < 300 && response.status !== 203
        ? text
        : yield* failure(server.cwd, response.status, text.slice(0, 2000));
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable(error) : error)),
    );
  };

  /** The account the token belongs to; a pull request names its people the same way. */
  const viewer = (server: Endpoint) =>
    send(server, { path: "_apis/connectionData", preview: true }).pipe(
      Effect.flatMap((raw) => read(server, "getViewer", raw, decodeConnectionData)),
      Effect.map(({ authenticatedUser: user }) => ({
        id: user.id,
        login:
          trimmed(user.properties?.Account?.$value) ?? trimmed(user.providerDisplayName) ?? user.id,
      })),
    );

  const probeAuth = configured.pipe(
    Effect.flatMap((config) => {
      if (config === null) return Effect.succeed(null);
      const auth = (status: SourceControlProviderAuth["status"], detail?: string) =>
        providerAuth({ status, host: config.web.host, detail });
      return viewer({
        cwd: "",
        collectionUrl: config.api.href.replace(/\/+$/u, ""),
        accessToken: config.accessToken,
        apiVersion: config.apiVersion,
      }).pipe(
        Effect.map(({ login }) =>
          providerAuth({ status: "authenticated", account: login, host: config.web.host }),
        ),
        Effect.catch((error) =>
          Effect.succeed(
            auth(
              error._tag === "AzureDevOpsCliAuthenticationError" ? "unauthenticated" : "unknown",
              error.detail,
            ),
          ),
        ),
        Effect.timeoutOption(PROBE_TIMEOUT),
        Effect.map(
          Option.getOrElse(() => auth("unknown", "Azure DevOps Server did not answer in time.")),
        ),
      );
    }),
  );

  const routed =
    <I extends { readonly cwd: string; readonly remoteUrl?: string }, A, E>(
      viaCli: (input: I) => Effect.Effect<A, E>,
      viaServer: (server: Server, input: I) => Effect.Effect<A, E>,
    ) =>
    (input: I) =>
      serverFor(input).pipe(
        Effect.flatMap((server) => (server === null ? viaCli(input) : viaServer(server, input))),
      );

  const getPullRequest = (server: Server, number: number) =>
    send(server, { path: pullRequestPath(server, { number }) }).pipe(
      Effect.flatMap((raw) => read(server, "getPullRequest", raw, decodePullRequestJson)),
      Effect.flatMap((pullRequest) =>
        pullRequest === null
          ? Effect.fail(
              new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestIncompleteError({
                command: "az",
                cwd: server.cwd,
                number,
              }),
            )
          : Effect.succeed(linked(server, pullRequest)),
      ),
    );

  const projectId = Effect.fn("AzureDevOpsServer.projectId")(function* (server: Server) {
    const key = `${server.collectionUrl}/${server.project}`;
    const held = projectIds.get(key);
    if (held !== undefined) return held;
    const raw = yield* send(server, {
      path: `_apis/projects/${encodeURIComponent(server.project)}`,
    });
    const { id } = yield* read(server, "listPolicyChecks", raw, decodeId);
    projectIds.set(key, id);
    return id;
  });

  const below =
    <A>(route: string, operation: string, decode: (raw: string) => Result.Result<A, unknown>) =>
    (
      server: Server,
      input: { readonly number: number; readonly location: AzureDevOpsRepositoryLocation },
    ): Effect.Effect<A, PullRequestCliError> =>
      send(server, { path: `${pullRequestPath(server, input)}/${route}` }).pipe(
        Effect.flatMap((raw) => read(server, operation, raw, decode)),
      );

  return (
    cli: AzureDevOpsCli.AzureDevOpsCli["Service"],
    pullRequests: AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli["Service"],
  ) => ({
    probeAuth,

    cli: AzureDevOpsCli.AzureDevOpsCli.of({
      ...cli,

      listPullRequests: routed(cli.listPullRequests, (server, input) =>
        send(server, {
          path: `${repositoryPath(server)}/pullrequests`,
          query: {
            "searchCriteria.sourceRefName": ref(SourceControlProvider.sourceBranch(input)),
            "searchCriteria.status": AzureDevOpsCli.toAzureStatus(input.state),
            $top: String(input.limit ?? 20),
          },
        }).pipe(
          Effect.flatMap((raw) => {
            const listed = decodeAzureDevOpsPullRequestListJson(rows(raw));
            return Result.isSuccess(listed)
              ? Effect.succeed(listed.success.map((pullRequest) => linked(server, pullRequest)))
              : Effect.fail(
                  new AzureDevOpsCli.AzureDevOpsPullRequestListDecodeError({
                    operation: "listPullRequests",
                    command: "az",
                    cwd: server.cwd,
                    outputLength: raw.length,
                    cause: listed.failure,
                  }),
                );
          }),
        ),
      ),

      getPullRequest: routed(cli.getPullRequest, (server, input) => {
        const id = AzureDevOpsCli.normalizeChangeRequestId(input.reference);
        if (id === null) return Effect.fail(failure(server.cwd, 404, input.reference));
        return send(server, { path: `${repositoryPath(server)}/pullrequests/${id}` }).pipe(
          Effect.flatMap((raw) => {
            const pullRequest = decodeAzureDevOpsPullRequestJson(raw);
            return Result.isSuccess(pullRequest)
              ? Effect.succeed(linked(server, pullRequest.success))
              : Effect.fail(
                  new AzureDevOpsCli.AzureDevOpsPullRequestDecodeError({
                    operation: "getPullRequest",
                    command: "az",
                    cwd: server.cwd,
                    outputLength: raw.length,
                    cause: pullRequest.failure,
                  }),
                );
          }),
        );
      }),

      createPullRequest: routed(cli.createPullRequest, (server, input) =>
        // T3 wrote the body file itself, so one it cannot read back is a defect.
        Effect.orDie(fileSystem.readFileString(input.bodyFile)).pipe(
          Effect.flatMap((description) =>
            send(server, {
              method: "POST",
              path: `${repositoryPath(server)}/pullrequests`,
              body: {
                sourceRefName: ref(SourceControlProvider.sourceBranch(input)),
                targetRefName: ref(input.target?.refName ?? input.baseBranch),
                title: input.title,
                description,
                isDraft: input.draft === true,
              },
            }),
          ),
          Effect.asVoid,
        ),
      ),

      getDefaultBranch: routed(cli.getDefaultBranch, (server) =>
        send(server, { path: repositoryPath(server) }).pipe(
          Effect.flatMap((raw) => {
            const repository = decodeDefaultBranch(raw);
            return Result.isSuccess(repository)
              ? Effect.succeed(
                  trimmed(repository.success.defaultBranch?.replace(/^refs\/heads\//u, "")),
                )
              : Effect.fail(
                  new AzureDevOpsCli.AzureDevOpsRepositoryDecodeError({
                    operation: "getDefaultBranch",
                    command: "az",
                    cwd: server.cwd,
                    outputLength: raw.length,
                    cause: repository.failure,
                  }),
                );
          }),
        ),
      ),
    }),

    pullRequests: AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli.of({
      getViewer: routed(pullRequests.getViewer, (server) =>
        viewer(server).pipe(Effect.map(({ login }) => login)),
      ),

      listPullRequests: routed(
        pullRequests.listPullRequests,
        Effect.fn("AzureDevOpsServer.listPullRequests")(function* (server, input) {
          const author = input.involvement === "authored" ? input.viewer : input.author;
          // Azure filters by identity id, and the only one known here is the viewer's.
          const viewerId =
            input.involvement === "reviewing" || author === input.viewer
              ? (yield* viewer(server)).id
              : undefined;
          const raw = yield* send(server, {
            path: `${repositoryPath(server)}/pullrequests`,
            query: {
              "searchCriteria.status": AzureDevOpsCli.toAzureStatus(input.state),
              ...(viewerId !== undefined && input.involvement === "reviewing"
                ? { "searchCriteria.reviewerId": viewerId }
                : {}),
              ...(viewerId !== undefined && author === input.viewer
                ? { "searchCriteria.creatorId": viewerId }
                : {}),
              $top: String(input.limit),
              $skip: String(input.cursor?.delivered ?? 0),
            },
          });
          const page = yield* read(
            server,
            "listPullRequests",
            rows(raw),
            decodePullRequestListJson,
          );
          return {
            items: page.items
              .filter(
                (pullRequest) =>
                  author === undefined ||
                  author === input.viewer ||
                  pullRequest.author?.login.toLowerCase() === author.toLowerCase(),
              )
              .map((pullRequest) => linked(server, pullRequest)),
            truncated: page.rawCount >= input.limit,
            cursorAdvance: page.rawCount,
          };
        }),
      ),

      getPullRequest: routed(pullRequests.getPullRequest, (server, input) =>
        getPullRequest(server, input.number),
      ),

      listPolicyChecks: routed(
        pullRequests.listPolicyChecks,
        Effect.fn("AzureDevOpsServer.listPolicyChecks")(function* (server, input) {
          const unreadable = (cause: unknown) =>
            new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError({
              command: "az",
              cwd: server.cwd,
              operation: "listPolicyChecks",
              cause,
            });
          const artifactId = `vstfs:///CodeReview/CodeReviewId/${yield* projectId(server)}/${input.number}`;
          const checks: PullRequestCheck[] = [];
          const perPage = AzureDevOpsPullRequestCli.POLICY_EVALUATIONS_PER_PAGE;
          for (
            let skip = 0;
            skip < AzureDevOpsPullRequestCli.MAX_POLICY_EVALUATIONS;
            skip += perPage
          ) {
            const raw = yield* send(server, {
              path: `${encodeURIComponent(server.project)}/_apis/policy/evaluations`,
              query: { artifactId, $top: String(perPage), $skip: String(skip) },
              preview: true,
            });
            const page = decodePolicyChecksJson(rows(raw), { isDraft: input.isDraft });
            if (!Result.isSuccess(page)) return yield* unreadable(page.failure);
            // A build's page is on the web host, which the API host's answer does not name.
            for (const check of page.success.checks) {
              checks.push({
                ...check,
                url: check.url?.replace(server.apiOrigin, server.webOrigin) ?? null,
              });
            }
            if (page.success.rawCount < perPage) return sortChecks(checks);
          }
          return yield* unreadable("Policy evaluations exceeded the read limit");
        }),
      ),

      listThreads: routed(
        pullRequests.listThreads,
        below("threads", "listThreads", decodeThreadsJson),
      ),

      listLabels: routed(pullRequests.listLabels, below("labels", "listLabels", decodeLabelsJson)),

      listIterations: routed(
        pullRequests.listIterations,
        below("iterations", "listIterations", decodeIterationsJson),
      ),

      listIterationChanges: routed(
        pullRequests.listIterationChanges,
        Effect.fn("AzureDevOpsServer.listIterationChanges")(function* (server, input) {
          const changes: AzureDevOpsChangeEntry[] = [];
          for (let skip = 0; ;) {
            const raw = yield* send(server, {
              path: `${pullRequestPath(server, input)}/iterations/${input.iterationId}/changes`,
              query: {
                $top: String(AzureDevOpsPullRequestCli.CHANGE_ENTRIES_PER_PAGE),
                $skip: String(skip),
              },
            });
            const page = yield* read(
              server,
              "listIterationChanges",
              raw,
              decodeIterationChangesJson,
            );
            changes.push(...page.changes);
            if (page.nextSkip === null) return { changes, truncated: false };
            if (
              page.nextSkip <= skip ||
              page.nextSkip >= AzureDevOpsPullRequestCli.MAX_CHANGE_ENTRIES
            ) {
              return { changes, truncated: true };
            }
            skip = page.nextSkip;
          }
        }),
      ),

      readItemContent: routed(pullRequests.readItemContent, (server, input) =>
        send(server, {
          path: `${repositoryPath(server, input.location)}/items`,
          query: {
            path: input.path.startsWith("/") ? input.path : `/${input.path}`,
            "versionDescriptor.versionType": "commit",
            "versionDescriptor.version": input.commit,
            includeContent: "true",
            includeContentMetadata: "true",
            $format: "json",
          },
        }).pipe(
          Effect.flatMap((raw) => read(server, "readItemContent", raw, decodeItemContentJson)),
        ),
      ),

      // The archive saves `az` a Python start per file. A request per file costs no such thing.
      readBlobs: routed(pullRequests.readBlobs, () => Effect.succeed(new Map())),

      runPullRequestAction: routed(
        pullRequests.runPullRequestAction,
        Effect.fn("AzureDevOpsServer.runPullRequestAction")(function* (server, input) {
          const path = pullRequestPath(server, input);
          const completes =
            input.action === "merge" ||
            (input.action === "enable-auto-merge" && input.mergeMethod !== undefined);
          const current = completes
            ? yield* send(server, { path }).pipe(
                Effect.flatMap((raw) =>
                  read(server, "runPullRequestAction", raw, decodePullRequestState),
                ),
              )
            : {};
          const raw = yield* send(server, {
            method: "PATCH",
            path,
            body: actionBody(input.action, {
              ...(input.action === "enable-auto-merge"
                ? { viewerId: (yield* viewer(server)).id }
                : {}),
              lastMergeSourceCommit: current.lastMergeSourceCommit,
              completionOptions: {
                ...current.completionOptions,
                mergeStrategy: input.mergeMethod === "squash" ? "squash" : "noFastForward",
              },
              mergeMethod: input.mergeMethod,
            }),
          });
          const updated = decodePullRequestJson(raw);
          return Result.isSuccess(updated) && updated.success !== null
            ? linked(server, updated.success)
            : undefined;
        }),
      ),

      updatePullRequest: routed(pullRequests.updatePullRequest, (server, input) =>
        send(server, {
          method: "PATCH",
          path: pullRequestPath(server, input),
          body: {
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { description: input.body }),
          },
        }).pipe(Effect.asVoid),
      ),

      setPullRequestReviewers: routed(
        pullRequests.setPullRequestReviewers,
        Effect.fn("AzureDevOpsServer.setPullRequestReviewers")(function* (server, input) {
          for (const reviewer of input.reviewers) {
            const raw = yield* send(server, {
              path: "_apis/identities",
              query: { searchFilter: "General", filterValue: reviewer, queryMembership: "None" },
            });
            const identities = yield* read(
              server,
              "setPullRequestReviewers",
              raw,
              decodeIdentities,
            );
            const [identity, ...others] = identities.value;
            if (identity === undefined || others.length > 0) {
              return yield* new AzureDevOpsPullRequestCli.AzureDevOpsReviewerNameError({
                command: "az",
                cwd: server.cwd,
              });
            }
            yield* send(server, {
              method: input.requested ? "PUT" : "DELETE",
              path: `${pullRequestPath(server, input)}/reviewers/${identity.id}`,
              ...(input.requested ? { body: { vote: 0 } } : {}),
            });
          }
        }),
      ),
    }),
  });
});

/**
 * `AzureDevOpsCli` and `AzureDevOpsPullRequestCli` as `az` answers them, except in a checkout of
 * the configured server, whose REST API answers with the access token instead.
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const route = yield* make;
    const cli = yield* AzureDevOpsCli.make;
    const pullRequests = yield* AzureDevOpsPullRequestCli.make.pipe(
      Effect.provideService(AzureDevOpsCli.AzureDevOpsCli, cli),
    );
    const routed = route(cli, pullRequests);
    return Context.make(AzureDevOpsCli.AzureDevOpsCli, routed.cli).pipe(
      Context.add(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli, routed.pullRequests),
      Context.add(AzureDevOpsServer, { probeAuth: routed.probeAuth }),
    );
  }),
);
