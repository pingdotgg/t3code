import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf, type RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PullRequestLinkedThreadsResult } from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import { resolveSelectableModel, type SelectableModelOption } from "@t3tools/shared/model";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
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
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import { parseUrl } from "@t3tools/shared/url";
import { mSource, type M } from "gt-i18n";
import { sourceControlClients } from "./sourceControlClients.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "./threadPullRequests.ts";

// Only a move to another host applies, as from Cursor Origin's web pages to its git host. A
// same-host page route could cut a repository path that contains `src/branch/`.
function gitHostUrlOf(repositoryUrl: string): string {
  const gitHostUrl = sourceControlClients.repositoryUrlFromPage(repositoryUrl);
  return gitHostUrl !== null && new URL(gitHostUrl).host !== new URL(repositoryUrl).host
    ? gitHostUrl
    : repositoryUrl;
}

/** The repository URL a change request, commit or page URL is in; else the value itself. */
function repositoryUrlOf(value: string): string {
  const changeRequest = sourceControlClients.parseChangeRequestUrl(value);
  if (changeRequest !== null) return gitHostUrlOf(changeRequest.link.repositoryUrl);
  const commit = sourceControlClients.parseCommitUrl(value);
  if (commit !== null) {
    const url = new URL(value);
    const depth = commit.link.repository.split("/").length;
    return gitHostUrlOf(
      `${url.origin}/${url.pathname.split("/").filter(Boolean).slice(0, depth).join("/")}`,
    );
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

interface PromptLinkProject {
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly archivedAt?: string | null | undefined;
}

/** `projects` is null while the reader's projects are not known yet. */
function readRepository(
  value: string,
  projects: ReadonlyArray<PromptLinkProject> | null,
): PromptLinkRepository | null {
  // An issue's page reduces to its repository on some hosts; a link naming one is a mistake.
  if (sourceControlClients.parseIssueUrl(value) !== null) return null;
  let url: URL;
  try {
    url = new URL(repositoryUrlOf(value));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() === "www.github.com") url.hostname = "github.com";
  const kind = sourceControlClients.recognizeRemote(url.href)?.kind ?? "unknown";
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
  const repository = { host, path, url: webUrl };
  // A link may only clone from a host T3 Code knows. A self-hosted server's name can say nothing,
  // so there the link must name a repository the reader already has.
  const readable =
    kind === "unknown"
      ? projects === null || findPromptLinkProjects(projects, repository).length > 0
      : isRepositoryRoot(kind, host, path, webUrl);
  return readable ? repository : null;
}

// Bitbucket Data Center clones from another path than its web page. An address above the page is a
// page route that cut the repository's own path, as in `gitHostUrlOf`.
function withCloneUrl(repository: PromptLinkRepository): PromptLinkRepository {
  const cloneUrl = sourceControlClients.repositoryUrlFromPage(repository.url);
  return cloneUrl === null || repository.url.startsWith(`${cloneUrl}/`)
    ? repository
    : { ...repository, url: cloneUrl };
}

/** Reads a link's repository and pull request URLs with every built-in source control host. */
const promptLinkSourceControl = (
  projects: ReadonlyArray<PromptLinkProject> | null,
): PromptLinkSourceControl => ({
  repository: (value) => {
    const repository = readRepository(value, projects);
    return repository && withCloneUrl(repository);
  },
  pullRequest: (value) => {
    const parsed = sourceControlClients.parseChangeRequestUrl(value);
    if (parsed === null) return null;
    const { definition, link } = parsed;
    const repository = readRepository(value, projects);
    if (repository === null) return null;
    const url = definition.changeRequestUrl({
      host: link.host,
      repository: repository.path,
      number: link.number,
      webUrl: repository.url,
    });
    return { repository: withCloneUrl(repository), number: link.number, url: url ?? value };
  },
});

const sshRemoteOf = (identity: RepositoryIdentity): boolean =>
  isSshRemoteUrl((identity.origin ?? identity.locator).remoteUrl ?? "");

/** The web server the checkout's own remote names, which only an HTTP(S) remote does. */
function remoteAuthorityOf(identity: RepositoryIdentity): string | null {
  const url = parseUrl((identity.origin ?? identity.locator).remoteUrl ?? "");
  return url !== null && (url.protocol === "https:" || url.protocol === "http:")
    ? url.host.toLowerCase()
    : null;
}

/**
 * The checkout's own repository on a server that serves its pages and HTTPS clones below a path
 * (`/git/owner/name`). An SSH remote leaves that path out, and so does the repository key; only
 * the web URL the server resolved for the primary remote says it. A fork cloned over SSH from the
 * same server borrows the path in front of its upstream's repository, which is as deep as its own.
 */
function mountedRepositoryOf(identity: RepositoryIdentity) {
  const web = identity.webUrl === undefined ? null : parseUrl(identity.webUrl);
  if (web === null || (web.protocol !== "https:" && web.protocol !== "http:")) return null;
  if (!sshRemoteOf(identity)) return null;
  const [host, ...own] = repositoryGroupingKeyOf(identity).split("/");
  const [primaryHost, ...primary] = identity.canonicalKey.split("/");
  const webPath = web.pathname.split("/").filter(Boolean);
  const mount = webPath.slice(0, -own.length);
  const upstream = webPath.slice(mount.length);
  if (
    host === undefined ||
    mount.length === 0 ||
    host !== primaryHost ||
    host !== web.hostname.toLowerCase() ||
    canonicalRepositoryPath(upstream.join("/")) !==
      canonicalRepositoryPath(primary.slice(-own.length).join("/"))
  ) {
    return null;
  }
  const path = [...mount, ...(identity.origin ? own : upstream)].join("/");
  return { host, authority: web.host.toLowerCase(), path, url: `${web.origin}/${path}` };
}

/** Whether the server found which forge serves the checkout's own repository, whatever its name. */
function isOnIdentifiedHost(identity: RepositoryIdentity): boolean {
  return (
    identity.provider !== undefined &&
    identity.provider !== "unknown" &&
    parseUrl(identity.webUrl ?? "")?.hostname.toLowerCase() ===
      repositoryGroupingKeyOf(identity).split("/")[0]
  );
}

/** The repository a link to work in this checkout names, or null when no link can name it. */
export function promptLinkRepositoryOf(
  identity: RepositoryIdentity | null | undefined,
): PromptLinkRepository | null {
  if (identity == null) return null;
  const sourceControl = promptLinkSourceControl(
    isOnIdentifiedHost(identity) ? [{ repositoryIdentity: identity }] : [],
  );
  const mounted = mountedRepositoryOf(identity);
  if (mounted !== null) {
    const repository = sourceControl.repository(mounted.url);
    if (repository?.path === mounted.path) return repository;
  }
  const key = sourceControlClients.canonicalRepositoryKey(repositoryGroupingKeyOf(identity));
  return sourceControl.repository(`https://${key}`);
}

/**
 * `projects` are the reader's own: a link to a host T3 Code does not recognize is read only when
 * one of them has its repository. Pass null while they are not known, which refuses no such link.
 */
export function parseNewThreadLink(
  search: string,
  resolve: M = mSource,
  options?: PromptLinkFormatOptions,
  projects: ReadonlyArray<PromptLinkProject> | null = [],
): PromptLinkResult<NewThreadLink> {
  return parseNewThreadLinkWith(search, promptLinkSourceControl(projects), resolve, options);
}

// GitCafe syncs a repository two-way with GitHub under the same path, so a checkout cloned from
// git.cafe counts as the linked GitHub repository.
const PROMPT_LINK_REPOSITORY_MIRRORS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "github.com": ["git.cafe", "staging.git.cafe"],
};

const repositoryKey = (key: string) =>
  sourceControlClients.canonicalRepositoryKey(key.toLowerCase());

/**
 * The repository's projects in the order given. Callers pass projects most recently active
 * first and open the first, so the user lands where they last worked.
 */
export function findPromptLinkProjects<P extends PromptLinkProject>(
  projects: ReadonlyArray<P>,
  repository: PromptLinkRepository,
): P[] {
  const hosts = [repository.host, ...(PROMPT_LINK_REPOSITORY_MIRRORS[repository.host] ?? [])];
  const keys = new Set(hosts.map((host) => repositoryKey(`${host}/${repository.path}`)));
  const linked = parseUrl(repository.url);
  const authority = linked?.host.toLowerCase();
  const exact = projects.filter(({ archivedAt, repositoryIdentity: identity }) => {
    if (archivedAt != null || identity == null) return false;
    if (keys.has(repositoryKey(repositoryGroupingKeyOf(identity)))) {
      // Keys carry no port. A link that names one is to that server only, so a checkout whose
      // remote names another is not it; a link without one may come from a key.
      const remote = linked?.port ? remoteAuthorityOf(identity) : null;
      return remote === null || remote === authority;
    }
    const mounted = mountedRepositoryOf(identity);
    // A known web address names its port, and another port is another server.
    return (
      mounted !== null &&
      mounted.authority === authority &&
      keys.has(repositoryKey(`${mounted.host}/${mounted.path}`))
    );
  });
  // Only a login on the checkout's machine tells a Forgejo server's path, so without one an SSH
  // checkout stands for its repository below any path. Elsewhere a longer path is another
  // repository, as in a GitLab subgroup.
  if (
    exact.length > 0 ||
    sourceControlClients.recognizeRemote(repository.url)?.kind !== "forgejo"
  ) {
    return exact;
  }
  const linkedPath = `/${canonicalRepositoryPath(repository.path)}`;
  return projects.filter(({ archivedAt, repositoryIdentity: identity }) => {
    if (archivedAt != null || identity == null) return false;
    if (!sshRemoteOf(identity)) return false;
    const [host, ...path] = repositoryKey(repositoryGroupingKeyOf(identity)).split("/");
    // The web URL is the primary remote's. On another host it says nothing of this server's path.
    const pathKnown =
      identity.webUrl !== undefined &&
      (identity.origin === undefined || identity.canonicalKey.split("/")[0] === host);
    return !pathKnown && host === repository.host && linkedPath.endsWith(`/${path.join("/")}`);
  });
}

export function findPromptLinkPullRequestThread<
  T extends {
    readonly updatedAt: string;
    readonly archivedAt?: string | null | undefined;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
    readonly lineage?: { readonly sideChat?: boolean | undefined } | undefined;
  },
>(threads: ReadonlyArray<T>, pullRequest: PromptLinkPullRequest): T | undefined {
  const key = threadPullRequestKeyOf({
    host: pullRequest.repository.host,
    repository: pullRequest.repository.path,
    number: pullRequest.number,
    url: pullRequest.url,
  });
  let latest: T | undefined;
  for (const thread of threads) {
    if (latest !== undefined && thread.updatedAt <= latest.updatedAt) continue;
    // Optimistic archive/delete updates stamp archivedAt before the server removes the row.
    if (thread.archivedAt != null) continue;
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

const PROVIDER_ALIASES: Record<string, string> = {
  claude: "claudeagent",
  copilot: "githubcopilot",
};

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
