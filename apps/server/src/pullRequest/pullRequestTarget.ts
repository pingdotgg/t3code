import type {
  OrchestrationProjectShell,
  SourceControlProviderKind,
  ThreadPullRequestKey,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import { pullRequestSyncKey } from "./pullRequestSyncKey.ts";

export interface PullRequestTarget {
  readonly url?: string | undefined;
  readonly repository?: string | undefined;
  readonly number?: number | undefined;
  readonly host?: string | undefined;
}

export class PullRequestUrlInvalidError extends Schema.TaggedError<
  PullRequestUrlInvalidError,
  { readonly brand: unique symbol }
>()("PullRequestUrlInvalidError", {}) {
  override get message(): string {
    return "This is not a recognised pull request URL. For other HTTP(S) URLs, also pass repository and number.";
  }
}

export class PullRequestTargetIncompleteError extends Schema.TaggedError<
  PullRequestTargetIncompleteError,
  { readonly brand: unique symbol }
>()("PullRequestTargetIncompleteError", {}) {
  override get message(): string {
    return "Pass either url, or both repository and number.";
  }
}

export class PullRequestHostRequiredError extends Schema.TaggedError<
  PullRequestHostRequiredError,
  { readonly brand: unique symbol }
>()("PullRequestHostRequiredError", {}) {
  override get message(): string {
    return "This thread's project has no recognised remote. Pass host or url.";
  }
}

export class PullRequestUrlUnavailableError extends Schema.TaggedError<
  PullRequestUrlUnavailableError,
  { readonly brand: unique symbol }
>()("PullRequestUrlUnavailableError", {}) {
  override get message(): string {
    return "This thread's project is on a host with no known pull request URL shape. Pass url.";
  }
}

export class PullRequestRepositoryInvalidError extends Schema.TaggedError<PullRequestRepositoryInvalidError>()(
  "PullRequestRepositoryInvalidError",
  {},
) {
  override get message(): string {
    return "Pass repository as owner/repo, without the host.";
  }
}

export type PullRequestTargetError =
  | PullRequestUrlInvalidError
  | PullRequestTargetIncompleteError
  | PullRequestHostRequiredError
  | PullRequestUrlUnavailableError
  | PullRequestRepositoryInvalidError;

export interface ResolvedTarget extends ThreadPullRequestKey {
  readonly url: string;
}

export function projectForPullRequestListing(
  project: OrchestrationProjectShell,
): OrchestrationProjectShell {
  const origin = project.repositoryIdentity?.origin;
  if (origin === undefined) return project;
  const remoteUrl = origin.remoteUrl ?? `https://${origin.canonicalKey}`;
  const provider = sourceControlDefinitions.recognizeRemote(remoteUrl);
  return {
    ...project,
    repositoryIdentity: {
      canonicalKey: origin.canonicalKey,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl },
      displayName: origin.displayName ?? origin.canonicalKey.split("/").slice(1).join("/"),
      ...(provider === null ? {} : { provider: provider.kind }),
    },
  };
}

function projectHostAndProvider(project: OrchestrationProjectShell | undefined): {
  readonly host: string | null;
  readonly kind: SourceControlProviderKind | null;
} {
  const identity = project?.repositoryIdentity;
  const kind = identity?.provider ?? null;
  if (!identity || kind === null) return { host: null, kind: null };
  return {
    host: sourceControlDefinitions.changeRequestHost(identity, kind),
    kind,
  };
}

// A known forge's change request URLs all parse, so anything else on its host is not one.
function hasKnownForge(host: string, project: OrchestrationProjectShell | undefined): boolean {
  if (sourceControlDefinitions.recognizeRemote(`https://${host}`)?.kind !== "unknown") return true;
  const projectHost = projectHostAndProvider(project);
  return projectHost.kind !== "unknown" && projectHost.host?.toLowerCase() === host;
}

export const resolveTarget = Effect.fn("PullRequestsToolkit.resolveTarget")(function* (
  input: PullRequestTarget,
  project: OrchestrationProjectShell | undefined,
) {
  if (input.url !== undefined) {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(input.url)?.link;
    if (parsed === undefined) {
      const url = URL.parse(input.url);
      if (
        url === null ||
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        hasKnownForge(url.host.toLowerCase(), project) ||
        input.repository === undefined ||
        input.number === undefined
      ) {
        return yield* new PullRequestUrlInvalidError({});
      }
      return {
        ...normalizeThreadPullRequestKey({
          host: url.host,
          repository: input.repository,
          number: input.number,
        }),
        url: input.url,
      } satisfies ResolvedTarget;
    }
    return {
      ...normalizeThreadPullRequestKey({ ...parsed, url: input.url }),
      url: input.url,
    } satisfies ResolvedTarget;
  }
  // A bare number names a PR in the project's own repository.
  const projectHost = projectHostAndProvider(project);
  const onProjectHost =
    input.host === undefined ||
    projectHost.host === null ||
    URL.parse(`https://${input.host}`)?.hostname ===
      URL.parse(`https://${projectHost.host}`)?.hostname;
  const inputRepository =
    input.repository ??
    (project?.repositoryIdentity != null && onProjectHost
      ? (sourceControlDefinitions.repositorySelector(project.repositoryIdentity) ?? undefined)
      : undefined);
  if (inputRepository === undefined || input.number === undefined) {
    return yield* new PullRequestTargetIncompleteError({});
  }
  // Azure DevOps tools name the project's repository by its bare name, which no URL can be built
  // from, so it is read as the project's full repository path.
  const own =
    project?.repositoryIdentity == null || inputRepository.includes("/")
      ? null
      : pullRequestSyncKey(
          {
            projectId: project.id,
            host: input.host,
            repository: inputRepository,
            number: input.number,
          },
          project.repositoryIdentity,
        );
  const host = (own?.host ?? input.host ?? projectHost.host)?.toLowerCase();
  if (host === undefined) {
    return yield* new PullRequestHostRequiredError({});
  }
  const repository = (own?.repository ?? inputRepository).toLowerCase();
  // Without a URL, a public forge host says what shape its change request URLs take;
  // any other host is taken to run the project's own forge.
  const kind = sourceControlDefinitions.findByPublicHost(host)?.kind ?? projectHost.kind;
  const definition = kind === null ? null : sourceControlDefinitions.get(kind);
  const url =
    definition?.changeRequestUrl({
      host,
      repository,
      number: input.number,
      remoteUrl:
        input.host === undefined || host === projectHost.host
          ? project?.repositoryIdentity?.locator.remoteUrl
          : undefined,
    }) ?? null;
  if (url === null) {
    // A known forge returns no URL when the repository is not in its shape.
    return yield* definition === null || definition.kind === "unknown"
      ? new PullRequestUrlUnavailableError({})
      : new PullRequestRepositoryInvalidError({});
  }
  return {
    ...normalizeThreadPullRequestKey({ host, repository, number: input.number, url }),
    url,
  } satisfies ResolvedTarget;
});
