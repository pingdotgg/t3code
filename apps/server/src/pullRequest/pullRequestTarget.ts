import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestRef, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import { pullRequestSyncKey } from "./pullRequestSyncKey.ts";

export interface PullRequestTarget {
  readonly url?: string | undefined;
  readonly repository?: string | undefined;
  readonly number?: number | undefined;
  readonly host?: string | undefined;
}

export class PullRequestUrlInvalidError extends Schema.TaggedError<PullRequestUrlInvalidError>()(
  "PullRequestUrlInvalidError",
  {},
) {
  override get message(): string {
    return "This is not a recognised pull request URL. For other HTTP(S) URLs, also pass repository and number.";
  }
}

export class PullRequestTargetIncompleteError extends Schema.TaggedError<PullRequestTargetIncompleteError>()(
  "PullRequestTargetIncompleteError",
  {},
) {
  override get message(): string {
    return "Pass url, or number and repository (default: this project's).";
  }
}

export class PullRequestNumberRequiredError extends Schema.TaggedError<PullRequestNumberRequiredError>()(
  "PullRequestNumberRequiredError",
  {},
) {
  override get message(): string {
    return "Pass number with repository, or omit both for this thread's branch PR.";
  }
}

export class PullRequestBranchHasNoneError extends Schema.TaggedError<PullRequestBranchHasNoneError>()(
  "PullRequestBranchHasNoneError",
  {},
) {
  override get message(): string {
    return "This thread's branch has no known PR. Pass number, or open one with pull_request_create.";
  }
}

export class PullRequestHostRequiredError extends Schema.TaggedError<PullRequestHostRequiredError>()(
  "PullRequestHostRequiredError",
  {},
) {
  override get message(): string {
    return "This thread's project has no recognised remote. Pass host or url.";
  }
}

export class PullRequestUrlUnavailableError extends Schema.TaggedError<PullRequestUrlUnavailableError>()(
  "PullRequestUrlUnavailableError",
  {},
) {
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

export interface ResolvedTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

/**
 * The links to `target`, best match first. A link made before a repository rename, or under a
 * GitHub proxy's host, keeps that name, while its URL has the current one once it has synced.
 * `publicHost` recognizes a proxy's link that hasn't.
 */
export const linksTo = Effect.fnUntraced(function* (
  links: ReadonlyArray<ThreadPullRequestLink>,
  target: ResolvedTarget,
  publicHost: (link: ThreadPullRequestLink) => Effect.Effect<string | null>,
) {
  const visible = links.filter((link) => link.source !== "stack-dismissed");
  const exact = visible.filter((link) => threadPullRequestKeysEqual(link, target));
  const byUrl = visible.filter((link) => {
    const current = sourceControlDefinitions.parseChangeRequestUrl(link.url)?.link;
    return current !== undefined && threadPullRequestKeysEqual(current, target);
  });
  const matched = new Set([...exact, ...byUrl]);
  const proxied = yield* Effect.filter(visible, (link) =>
    !matched.has(link) && threadPullRequestKeysEqual({ ...link, host: target.host }, target)
      ? publicHost(link).pipe(Effect.map((host) => host === target.host))
      : Effect.succeed(false),
  );
  return [...matched, ...proxied];
});

/** `target` by its public address, given the public host its own host is a proxy to. */
export function publicTarget(target: ResolvedTarget, publicHost: string | null): ResolvedTarget {
  if (publicHost === null) return target;
  const url = sourceControlDefinitions
    .findByPublicHost(publicHost)
    ?.changeRequestUrl({ ...target, host: publicHost });
  return url == null ? target : { ...target, host: publicHost, url };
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
      ...normalizeThreadPullRequestKey(parsed),
      url: canonicalizeGitCafePullRequestUrl(input.url),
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
  const recognizedKind = sourceControlDefinitions.recognizeRemote(`https://${host}`)?.kind;
  const kind =
    sourceControlDefinitions.findByPublicHost(host)?.kind ??
    (recognizedKind === "gitcafe" ? recognizedKind : projectHost.kind);
  const definition = kind === null ? null : sourceControlDefinitions.get(kind);
  const ownIdentity = project?.repositoryIdentity;
  // `onProjectHost` compares names only, and another port is another server.
  const requestedHost = URL.parse(`https://${input.host}`);
  const namesOtherPort =
    onProjectHost &&
    requestedHost !== null &&
    requestedHost.port !== "" &&
    requestedHost.host !== URL.parse(`https://${projectHost.host}`)?.host;
  const namesOwnRepository =
    ownIdentity != null &&
    onProjectHost &&
    !namesOtherPort &&
    sourceControlDefinitions.repositorySelector(ownIdentity)?.toLowerCase() === repository;
  const url =
    definition?.changeRequestUrl({
      host,
      repository,
      number: input.number,
      remoteUrl: project?.repositoryIdentity?.locator.remoteUrl,
      // Only this names a path the server is mounted below when the remote is SSH.
      ...(namesOwnRepository ? { webUrl: ownIdentity.webUrl } : {}),
    }) ?? null;
  if (url === null) {
    // A known forge returns no URL when the repository is not in its shape.
    return yield* definition === null || definition.kind === "unknown"
      ? new PullRequestUrlUnavailableError({})
      : new PullRequestRepositoryInvalidError({});
  }
  // The hostname alone may not say which forge's spelling this is, but the project's forge does.
  const key =
    definition?.canonicalRepositoryKey?.(`${host}/${repository}`, true) ?? `${host}/${repository}`;
  const separator = key.indexOf("/");
  return {
    ...normalizeThreadPullRequestKey({
      host: key.slice(0, separator),
      repository: key.slice(separator + 1),
      number: input.number,
      url,
    }),
    url: canonicalizeGitCafePullRequestUrl(url),
  } satisfies ResolvedTarget;
});

/** Whether a call names a pull request, even incompletely. One that does never gets a default. */
export const namesPullRequest = (input: PullRequestTarget) =>
  input.url !== undefined ||
  input.repository !== undefined ||
  input.number !== undefined ||
  input.host !== undefined;

/** The PR of the thread's branch, for a call that names none. */
export const resolveBranchTarget = Effect.fn("PullRequestsToolkit.resolveBranchTarget")(function* <
  E,
>(
  thread: OrchestrationV2ThreadShell,
  project: OrchestrationProjectShell | undefined,
  readSummary: (ref: PullRequestRef) => Effect.Effect<PullRequestSummary, E>,
) {
  // Status sync sets branchPullRequest later, so a PR this thread just opened counts too,
  // unless it is another branch's.
  const opened =
    thread.branchPullRequest == null
      ? threadPullRequestsOf(thread).findLast(
          (link) =>
            link.source === "created" &&
            (link.snapshot === null || link.snapshot.headBranch === thread.branch),
        )
      : undefined;
  const known = thread.branchPullRequest ?? opened;
  if (known === undefined) return yield* new PullRequestBranchHasNoneError();
  // Its own URL names its host, which a project without a recognised remote cannot.
  const target = yield* resolveTarget(
    { url: known.url, repository: known.repository, number: known.number },
    project,
  );
  if (opened !== undefined && opened.snapshot === null) {
    // Not synced yet, so only the host knows which branch it was opened from.
    const summary = yield* readSummary({
      projectId: thread.projectId,
      host: target.host,
      repository: target.repository,
      number: target.number,
    });
    if (summary.headBranch !== thread.branch) return yield* new PullRequestBranchHasNoneError();
  }
  return target;
});
