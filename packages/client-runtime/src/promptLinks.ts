import {
  repositoryGroupingKeyOf,
  type EnvironmentId,
  type ModelSelection,
  type PullRequestLinkedThreadsResult,
  type RepositoryIdentity,
  type ServerProvider,
  type ThreadLinkedPullRequest,
  type ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import { resolveSelectableModel, type SelectableModelOption } from "@t3tools/shared/model";
import type { AsyncResult } from "effect/reactivity";
import type {
  NewThreadLink,
  PromptLinkPullRequest,
  PromptLinkRepository,
  PromptLinkResult,
  PromptLinkSourceControl,
} from "@t3tools/shared/promptLinks";
import {
  type PromptLinkFormatOptions,
  parseNewThreadLink as parseNewThreadLinkWith,
} from "@t3tools/shared/promptLinksCopy";
import { mSource, type M } from "gt-i18n";
import { sourceControlClients } from "./sourceControlClients.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "./threadPullRequests.ts";

/**
 * Public hosts whose URL shapes T3 Code reads without bundling their source-control integration.
 * The link feature only needs to name the repository, not talk to the host.
 */
const BITBUCKET_PUBLIC_HOST = "bitbucket.org";
const BITBUCKET_ROUTE =
  /^\/([^/]+)\/([^/]+)(?:\/(?:pull-requests\/\d+|commits\/[0-9a-f]+|src(?:\/.*)?))?\/?$/iu;
const AZURE_DEV_PUBLIC_HOST = "dev.azure.com";
const AZURE_DEV_ROUTE = /^\/([^/]+)\/([^/]+)\/_git\/([^/]+?)\/?$/u;

function genericRepository(value: string): PromptLinkRepository | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (host === BITBUCKET_PUBLIC_HOST) {
    const match = BITBUCKET_ROUTE.exec(url.pathname);
    if (match?.[1] === undefined || match[2] === undefined) return null;
    const name = match[2].replace(/\.git$/iu, "");
    if (name.length === 0) return null;
    const path = `${match[1]}/${name}`;
    return { host, path, url: `https://${host}/${path}` };
  }
  if (host === AZURE_DEV_PUBLIC_HOST) {
    const match = AZURE_DEV_ROUTE.exec(url.pathname);
    if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
    const path = `${match[1]}/${match[2]}/_git/${match[3]}`;
    return { host, path, url: `https://${host}/${path}` };
  }
  return null;
}

/** The repository URL a change request, commit or page URL is in; else the value itself. */
function repositoryUrlOf(value: string): string {
  const changeRequest = sourceControlClients.parseChangeRequestUrl(value);
  if (changeRequest !== null) return changeRequest.link.repositoryUrl;
  const commit = sourceControlClients.parseCommitUrl(value);
  if (commit !== null) {
    const url = new URL(value);
    const depth = commit.link.repository.split("/").length;
    return `${url.origin}/${url.pathname.split("/").filter(Boolean).slice(0, depth).join("/")}`;
  }
  return sourceControlClients.repositoryUrlFromPage(value) ?? value;
}

// Only the host knows how deep its repository paths go, so a path is a repository when the host
// reads a change request built below it as that repository's, by path or by the repository URL it
// gives back (TanStack Source reads `@owner/name` as `owner/name`). A deeper page never passes.
function isRepositoryRoot(kind: string, host: string, path: string, webUrl: string): boolean {
  const changeRequestUrl = sourceControlClients
    .find(kind)
    ?.changeRequestUrl({ host, repository: path, number: 1, webUrl });
  const parsed = changeRequestUrl
    ? sourceControlClients.parseChangeRequestUrl(changeRequestUrl)
    : null;
  return (
    parsed?.definition.kind === kind &&
    (parsed.link.repository === canonicalRepositoryPath(path) ||
      parsed.link.repositoryUrl === webUrl)
  );
}

function readRepository(value: string): PromptLinkRepository | null {
  // An issue's page reduces to its repository on some hosts; a link naming one is a mistake.
  if (sourceControlClients.parseIssueUrl(value) !== null) return null;
  const generic = genericRepository(value);
  if (generic !== null) return generic;
  let url: URL;
  try {
    url = new URL(repositoryUrlOf(value));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() === "www.github.com") url.hostname = "github.com";
  // A link may only clone from a host T3 Code knows.
  const kind = sourceControlClients.recognizeRemote(url.href)?.kind ?? "unknown";
  if (kind === "unknown") return null;
  const written = url.pathname.replace(/\/+$/u, "").replace(/^\/+/u, "");
  // Most hosts drop a trailing `.git`; one whose repository keys keep it (Azure) names it literally.
  const keepsGitSuffix = /\.git$/iu.test(
    sourceControlClients.repositoryKeyFromRemote(`${url.origin}/${written}`),
  );
  const path = keepsGitSuffix ? written : written.replace(/\.git$/iu, "");
  const segments = path.split("/");
  if (segments.length < 2 || segments.some((segment) => /^(?:\.+)?$/u.test(segment))) return null;
  const host = url.hostname.toLowerCase();
  // A link may say http, but the clone it offers always goes over https.
  const webUrl = `https://${url.host}/${path}`;
  return isRepositoryRoot(kind, host, path, webUrl) ? { host, path, url: webUrl } : null;
}

/** Reads a link's repository and pull request URLs with every built-in source control host. */
export const promptLinkSourceControl: PromptLinkSourceControl = {
  repository: readRepository,
  pullRequest: (value) => {
    let pullRequestUrl: URL;
    try {
      pullRequestUrl = new URL(value);
    } catch {
      return null;
    }
    if (pullRequestUrl.hostname.toLowerCase() === BITBUCKET_PUBLIC_HOST) {
      const match = /^\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)(?:\/|$)/u.exec(
        pullRequestUrl.pathname,
      );
      const repository =
        match?.[1] === undefined || match[2] === undefined
          ? null
          : readRepository(`https://${BITBUCKET_PUBLIC_HOST}/${match[1]}/${match[2]}`);
      if (repository === null || match?.[3] === undefined) return null;
      const number = Number(match[3]);
      return Number.isSafeInteger(number) && number > 0
        ? { repository, number, url: `${repository.url}/pull-requests/${number}` }
        : null;
    }
    const parsed = sourceControlClients.parseChangeRequestUrl(value);
    if (parsed === null) return null;
    const { definition, link } = parsed;
    const repository = readRepository(value);
    if (repository === null) return null;
    const url = definition.changeRequestUrl({
      host: link.host,
      repository: repository.path,
      number: link.number,
      webUrl: repository.url,
    });
    return { repository, number: link.number, url: url ?? value };
  },
};

export function parseNewThreadLink(
  search: string,
  resolve: M = mSource,
  options?: PromptLinkFormatOptions,
): PromptLinkResult<NewThreadLink> {
  return parseNewThreadLinkWith(search, promptLinkSourceControl, resolve, options);
}

// Bitbucket Cloud also clones over its SSH hosts; a checkout cloned there is the same repository.
const GENERIC_REPOSITORY_HOST_ALIASES: Readonly<Record<string, string>> = {
  "altssh.bitbucket.org": BITBUCKET_PUBLIC_HOST,
  "ssh.bitbucket.org": BITBUCKET_PUBLIC_HOST,
};

const repositoryKey = (key: string) => {
  const lower = key.toLowerCase();
  const slash = lower.indexOf("/");
  const host = slash < 0 ? lower : lower.slice(0, slash);
  const alias = GENERIC_REPOSITORY_HOST_ALIASES[host];
  return sourceControlClients.canonicalRepositoryKey(
    alias === undefined ? lower : slash < 0 ? alias : `${alias}${lower.slice(slash)}`,
  );
};

/**
 * The repository's projects in the order given. Callers pass projects most recently active
 * first and open the first, so the user lands where they last worked.
 */
export function findPromptLinkProjects<
  P extends {
    readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
    readonly archivedAt?: string | null | undefined;
  },
>(projects: ReadonlyArray<P>, repository: PromptLinkRepository): P[] {
  const key = repositoryKey(`${repository.host}/${repository.path}`);
  return projects.filter(
    (project) =>
      project.archivedAt == null &&
      project.repositoryIdentity != null &&
      repositoryKey(repositoryGroupingKeyOf(project.repositoryIdentity)) === key,
  );
}

export function findPromptLinkPullRequestThread<
  T extends {
    readonly updatedAt: string;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
    readonly lineage?: { readonly sideChat?: boolean | undefined } | undefined;
  },
>(threads: ReadonlyArray<T>, pullRequest: PromptLinkPullRequest): T | undefined {
  const key = threadPullRequestKeyOf({
    host: pullRequest.repository.host,
    repository: pullRequest.repository.path,
    number: pullRequest.number,
    // Links normalize a provider target from their URL; pass the same URL so both keys agree.
    url: pullRequest.url,
  });
  let latest: T | undefined;
  for (const thread of threads) {
    if (latest !== undefined && thread.updatedAt <= latest.updatedAt) continue;
    // Side chats inherit their parent's links but stay hidden.
    if (thread.lineage?.sideChat === true) continue;
    const linked = visibleThreadPullRequests(threadPullRequestsOf(thread)).some(
      (link) => threadPullRequestKeyOf(link) === key,
    );
    if (linked) latest = thread;
  }
  return latest;
}

/**
 * The first open thread from per-environment pull request lookups, in the order given, once
 * every lookup before it has answered. `null` when none has one; `undefined` until then.
 */
export function pickPromptLinkPullRequestThread(
  lookups: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<PullRequestLinkedThreadsResult, unknown>;
  }>,
): { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null | undefined {
  for (const { environmentId, result } of lookups) {
    if (result._tag === "Initial" || result.waiting) return undefined;
    const thread =
      result._tag === "Success"
        ? result.value.threads.find((candidate) => candidate.archivedAt === null)
        : undefined;
    if (thread !== undefined) return { environmentId, id: thread.id };
  }
  return null;
}

const PROVIDER_ALIASES: Record<string, string> = { claude: "claudeagent" };

/**
 * Ready instances are searched before warning ones for the requested model. `exact` is
 * false when none offers it, so the first instance's default model stands in. Null when no
 * usable instance of that provider exists; the user's default applies then.
 */
export function resolvePromptLinkModelSelection(
  providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "driver" | "enabled" | "availability" | "status"> & {
      readonly models: ReadonlyArray<
        SelectableModelOption & { readonly isDefault?: boolean | undefined }
      >;
    }
  >,
  request: { readonly provider: string; readonly model: string | null },
): { readonly selection: ModelSelection; readonly exact: boolean } | null {
  const driver = PROVIDER_ALIASES[request.provider] ?? request.provider;
  const usable = providers.filter(
    (provider) =>
      provider.driver.toLowerCase() === driver &&
      provider.enabled &&
      provider.availability !== "unavailable",
  );
  const candidates = [
    ...usable.filter((provider) => provider.status === "ready"),
    ...usable.filter((provider) => provider.status === "warning"),
  ];
  const fallback = candidates[0];
  if (fallback === undefined) return null;
  if (request.model !== null) {
    for (const candidate of candidates) {
      const requested = resolveSelectableModel(candidate.driver, request.model, candidate.models);
      if (requested !== null) {
        return {
          selection: { instanceId: candidate.instanceId, model: requested },
          exact: true,
        };
      }
    }
  }
  const model = (fallback.models.find((candidate) => candidate.isDefault) ?? fallback.models[0])
    ?.slug;
  if (model === undefined) return null;
  return {
    selection: { instanceId: fallback.instanceId, model },
    exact: request.model === null,
  };
}
