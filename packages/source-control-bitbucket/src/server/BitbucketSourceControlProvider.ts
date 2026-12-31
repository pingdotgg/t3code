import {
  SourceControlProviderKind,
  SourceControlProviderError,
  type ChangeRequest,
  type SourceControlFailureReason,
} from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BitbucketApi from "./BitbucketApi.ts";
import type { NormalizedBitbucketPullRequestRecord } from "./bitbucketPullRequests.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import type { SourceControlApiDiscoverySpec } from "@t3tools/source-control-core/server/discovery";

const isRepositoryLocatorError = Schema.is(BitbucketApi.BitbucketRepositoryLocatorError);

/** A repository named some other way than `workspace/repository` is the user's to fix. */
const repositoryDetail = (error: BitbucketApi.BitbucketApiError, fallback: string) =>
  isRepositoryLocatorError(error) ? error.detail : fallback;

/**
 * What the user can do about a Bitbucket failure: the status Bitbucket sent, as the pull request
 * provider already reports it. Errors with no status keep the operation's own detail.
 */
function failure(
  error: BitbucketApi.BitbucketApiError,
  fallback: string,
): { readonly detail: string; readonly reason?: SourceControlFailureReason } {
  switch (error._tag) {
    case "BitbucketAuthenticationError":
      return {
        detail: error.detail,
        reason: error.credentialed && error.status === 403 ? "forbidden" : "unauthenticated",
      };
    case "SettingsSecretUnresolvedError":
      return { detail: error.message, reason: "unauthenticated" };
    case "SourceControlRateLimitPausedError":
      return { detail: error.detail, reason: "rate-limited" };
    case "BitbucketResponseError":
    case "BitbucketResponseBodyReadError":
      return {
        detail: error.detail,
        ...(error.status === 429
          ? { reason: "rate-limited" }
          : error.status === 404
            ? { reason: "not-found" }
            : {}),
      };
    default:
      return { detail: repositoryDetail(error, fallback) };
  }
}

function toChangeRequest(summary: NormalizedBitbucketPullRequestRecord): ChangeRequest {
  return {
    provider: SourceControlProviderKind.make("bitbucket"),
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    ...(summary.headSha !== undefined ? { headSha: summary.headSha } : {}),
    state: summary.state,
    ...(summary.isDraft === true ? { isDraft: true } : {}),
    updatedAt: summary.updatedAt ?? Option.none(),
    ...(summary.isCrossRepository !== undefined
      ? { isCrossRepository: summary.isCrossRepository }
      : {}),
    ...(summary.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner }
      : {}),
    ...(summary.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin }
      : {}),
  };
}

export const make = Effect.gen(function* () {
  const bitbucket = yield* BitbucketApi.BitbucketApi;

  return SourceControlProvider.SourceControlProvider.of({
    kind: SourceControlProviderKind.make("bitbucket"),
    listChangeRequests: Effect.fn("BitbucketSourceControlProvider.listChangeRequests")(
      function (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        return bitbucket
          .listPullRequests({
            cwd: input.cwd,
            ...(input.context ? { context: input.context } : {}),
            headSelector: input.headSelector,
            ...(source ? { source } : {}),
            state: input.state,
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          })
          .pipe(
            Effect.map((items) => items.map(toChangeRequest)),
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("bitbucket"),
                  operation: "listChangeRequests",
                  cwd: input.cwd,
                  reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                    input.headSelector,
                  ),
                  ...failure(error, "Failed to list change requests."),
                  cause: error,
                }),
            ),
          );
      },
    ),
    getChangeRequest: Effect.fn("BitbucketSourceControlProvider.getChangeRequest")(
      function (input) {
        return bitbucket.getPullRequest(input).pipe(
          Effect.map(toChangeRequest),
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "getChangeRequest",
                cwd: input.cwd,
                reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.reference,
                ),
                ...failure(error, "Failed to get change request."),
                cause: error,
              }),
          ),
        );
      },
    ),
    createChangeRequest: Effect.fn("BitbucketSourceControlProvider.createChangeRequest")(
      function (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        return bitbucket
          .createPullRequest({
            cwd: input.cwd,
            ...(input.context ? { context: input.context } : {}),
            baseBranch: input.baseRefName,
            headSelector: input.headSelector,
            ...(source ? { source } : {}),
            ...(input.target ? { target: input.target } : {}),
            title: input.title,
            bodyFile: input.bodyFile,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("bitbucket"),
                  operation: "createChangeRequest",
                  cwd: input.cwd,
                  reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                    input.headSelector,
                  ),
                  ...failure(error, "Failed to create change request."),
                  cause: error,
                }),
            ),
          );
      },
    ),
    getRepositoryCloneUrls: Effect.fn("BitbucketSourceControlProvider.getRepositoryCloneUrls")(
      function (input) {
        return bitbucket.getRepositoryCloneUrls(input).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "getRepositoryCloneUrls",
                cwd: input.cwd,
                repository: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.repository,
                ),
                ...failure(error, "Failed to get repository clone URLs."),
                cause: error,
              }),
          ),
        );
      },
    ),
    createRepository: Effect.fn("BitbucketSourceControlProvider.createRepository")(
      function (input) {
        return bitbucket.createRepository(input).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "createRepository",
                cwd: input.cwd,
                repository: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.repository,
                ),
                ...failure(error, "Failed to create repository."),
                cause: error,
              }),
          ),
        );
      },
    ),
    getDefaultBranch: Effect.fn("BitbucketSourceControlProvider.getDefaultBranch")(
      function (input) {
        return bitbucket
          .getDefaultBranch({
            cwd: input.cwd,
            ...(input.context ? { context: input.context } : {}),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("bitbucket"),
                  operation: "getDefaultBranch",
                  cwd: input.cwd,
                  ...failure(error, "Failed to get default branch."),
                  cause: error,
                }),
            ),
          );
      },
    ),
    checkoutChangeRequest: Effect.fn("BitbucketSourceControlProvider.checkoutChangeRequest")(
      function (input) {
        return bitbucket
          .checkoutPullRequest({
            cwd: input.cwd,
            ...(input.context ? { context: input.context } : {}),
            reference: input.reference,
            ...(input.force !== undefined ? { force: input.force } : {}),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("bitbucket"),
                  operation: "checkoutChangeRequest",
                  cwd: input.cwd,
                  reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                    input.reference,
                  ),
                  ...failure(error, "Failed to check out change request."),
                  cause: error,
                }),
            ),
          );
      },
    ),
  });
});

export const makeDiscovery = Effect.gen(function* () {
  const bitbucket = yield* BitbucketApi.BitbucketApi;

  return {
    type: "api",
    kind: SourceControlProviderKind.make("bitbucket"),
    label: "Bitbucket",
    installHint: "Add a Bitbucket token in Settings → Source control & issues.",
    probeAuth: bitbucket.probeAuth,
  } satisfies SourceControlApiDiscoverySpec;
});
