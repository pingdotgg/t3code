import * as Effect from "effect/Effect";
import { GraphQLClient, GraphQLClientError } from "effect/graphql";
import { SourceControlProviderKind, type DeploymentState } from "@t3tools/contracts";
import {
  DeploymentTrackerError,
  type DeploymentTrackerApi,
  type TrackerDeploymentPage,
} from "@t3tools/source-control-core/server/Deployments";

import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import { DeploymentsGraphQLGroup, type DeploymentRow } from "./deployments.graphql.ts";

const KIND = SourceControlProviderKind.make("github");

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;

/**
 * GitHub's deployment and status states in the neutral vocabulary. A state GitHub adds later
 * reads as `pending` rather than failing the row: unknown means unjudged, not broken.
 */
const GITHUB_DEPLOYMENT_STATE: Record<string, DeploymentState> = {
  PENDING: "pending",
  QUEUED: "pending",
  WAITING: "pending",
  IN_PROGRESS: "in_progress",
  SUCCESS: "success",
  ACTIVE: "success",
  FAILURE: "failure",
  ERROR: "failure",
  INACTIVE: "inactive",
  ABANDONED: "inactive",
  DESTROYED: "inactive",
};

export function toDeploymentState(state: string | null | undefined): DeploymentState {
  if (state === null || state === undefined) return "pending";
  return GITHUB_DEPLOYMENT_STATE[state] ?? "pending";
}

const nonEmpty = (value: string | null | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/** A listing row in the neutral shape, or null where the row names no usable commit. */
export function toTrackerDeployment(
  row: DeploymentRow,
  input: { readonly host: string; readonly scope: string },
): TrackerDeploymentPage["items"][number] | null {
  const sha = row.commitOid.trim();
  if (sha === "") return null;
  const status = row.latestStatus;
  const environment = nonEmpty(row.environment ?? row.originalEnvironment) ?? "unknown";
  const ref = nonEmpty(row.ref?.name);
  const description = nonEmpty(status?.description ?? row.description);
  return {
    id: row.id,
    environment,
    state: toDeploymentState(row.state ?? status?.state),
    ...(ref === undefined ? {} : { ref }),
    sha,
    url:
      nonEmpty(status?.environmentUrl) ??
      nonEmpty(status?.logUrl) ??
      `https://${input.host}/${input.scope}/deployments`,
    ...(description === undefined ? {} : { description }),
    creator: {
      login: row.creator.login,
      name: row.creator.__typename === "User" ? row.creator.name : null,
      avatarUrl: row.creator.avatarUrl,
    },
    createdAt: row.createdAt,
    updatedAt: status?.createdAt ?? row.createdAt,
  };
}

function reasonFor(
  error: GitHubRequestPolicy.GitHubApiError | GraphQLClientError.GraphQLClientError,
): DeploymentTrackerError["reason"] {
  switch (error._tag) {
    case "GitHubCliMissingError":
      return "missing-tool";
    case "GitHubNotSignedInError":
    case "GitHubHostDisabledError":
    case "GitHubApiAuthenticationError":
      return "unauthenticated";
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return "rate-limited";
    case "GitHubApiNotFoundError":
      return "not-found";
    default:
      return "failed";
  }
}

const FAILURE_DETAIL: Record<DeploymentTrackerError["reason"], string> = {
  "missing-tool": "GitHub CLI is not installed.",
  unauthenticated: "GitHub authentication is unavailable. Sign in and retry.",
  "rate-limited": "GitHub API rate limit exceeded.",
  "not-found": "GitHub could not find the requested repository.",
  failed: "The GitHub deployments request failed.",
};

const group = DeploymentsGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth);

export const make = Effect.gen(function* () {
  const client = yield* GraphQLClient.make(group).pipe(Effect.provide(GitHubGraphQlClient.layer));

  const fail =
    (operation: string) =>
    (error: GitHubRequestPolicy.GitHubApiError | GraphQLClientError.GraphQLClientError) =>
      new DeploymentTrackerError({
        provider: KIND,
        operation,
        reason: reasonFor(error),
        detail: GraphQLClientError.isGraphQLClientError(error)
          ? `GitHub returned an unreadable ${operation} response.`
          : FAILURE_DETAIL[reasonFor(error)],
        ...("retryAt" in error && error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
        cause: error,
      });

  const graphql =
    (host: string, operation: string) =>
    <A, E extends GitHubRequestPolicy.GitHubApiError | GraphQLClientError.GraphQLClientError, R>(
      effect: Effect.Effect<A, E, R>,
    ) =>
      effect.pipe(GitHubGraphQlClient.call({ host, operation }), Effect.mapError(fail(operation)));

  const repository = Effect.fn("GitHubDeployments.repository")(function* (
    scope: string,
    operation: string,
  ) {
    if (!REPOSITORY.test(scope) || scope.endsWith("/.") || scope.endsWith("/..")) {
      return yield* new DeploymentTrackerError({
        provider: KIND,
        operation,
        reason: "failed",
        detail: "A repository was named that GitHub cannot address.",
      });
    }
    const [owner = "", name = ""] = scope.split("/");
    return { owner, name };
  });

  const deployments: DeploymentTrackerApi = {
    kind: KIND,
    listDeployments: (input) =>
      repository(input.scope, "listDeployments").pipe(
        Effect.flatMap(({ owner, name }) =>
          client
            .DeploymentList({
              owner,
              name,
              rows: Math.min(Math.max(Math.trunc(input.limit), 1), 100),
              ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            })
            .pipe(
              graphql(input.host, "listDeployments"),
              Effect.map((result) => {
                const connection = result.repository?.deployments;
                const nodes = connection?.nodes ?? [];
                const items = [];
                for (const row of nodes) {
                  if (row === null) continue;
                  const item = toTrackerDeployment(row, input);
                  if (item !== null) items.push(item);
                }
                const pageInfo = connection?.pageInfo;
                return {
                  items,
                  nextCursor:
                    pageInfo?.hasNextPage === true && pageInfo.endCursor !== null
                      ? pageInfo.endCursor
                      : null,
                };
              }),
            ),
        ),
      ),
  };
  return deployments;
});
