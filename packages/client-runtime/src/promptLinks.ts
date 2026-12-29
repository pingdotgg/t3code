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
import { parseUrl } from "@t3tools/shared/url";
import { mSource, type M } from "gt-i18n";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { EnvironmentProject } from "./state/models.ts";
import {
  selectGroupProjectPerEnvironment,
  type ProjectGroupingSettings,
} from "./state/projectGrouping.ts";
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

function readRepository(value: string): PromptLinkRepository | null {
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

// Bitbucket Data Center clones from another path than its web page. An address above the page is a
// page route that cut the repository's own path, as in `gitHostUrlOf`.
function withCloneUrl(repository: PromptLinkRepository): PromptLinkRepository {
  const cloneUrl = sourceControlClients.repositoryUrlFromPage(repository.url);
  return cloneUrl === null || repository.url.startsWith(`${cloneUrl}/`)
    ? repository
    : { ...repository, url: cloneUrl };
}

/** Reads a link's repository and pull request URLs with every built-in source control host. */
const promptLinkSourceControl: PromptLinkSourceControl = {
  repository: (value) => {
    const repository = readRepository(value);
    return repository && withCloneUrl(repository);
  },
  pullRequest: (value) => {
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
    return { repository: withCloneUrl(repository), number: link.number, url: url ?? value };
  },
};

export function parseNewThreadLink(
  search: string,
  resolve: M = mSource,
  options?: PromptLinkFormatOptions,
): PromptLinkResult<NewThreadLink> {
  return parseNewThreadLinkWith(search, promptLinkSourceControl, resolve, options);
}

// GitCafe syncs a repository two-way with GitHub under the same path, so a checkout cloned from
// git.cafe counts as the linked GitHub repository.
const PROMPT_LINK_REPOSITORY_MIRRORS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "github.com": ["git.cafe", "staging.git.cafe"],
};

const repositoryKey = (key: string) =>
  sourceControlClients.canonicalRepositoryKey(key.toLowerCase());

// Repository keys drop ports, yet one hostname can serve a separate forge on each. Only an HTTP
// remote or the web URL the server resolved names that port; an SSH remote's is its SSH server's.
// Null when neither does. Spelled over https as a link's repository is, so `:443` is no port.
function webPortOf(identity: RepositoryIdentity): string | null {
  // The grouping key is the origin's when there is one, and the web URL is never the origin's.
  const addresses = identity.origin
    ? [identity.origin.remoteUrl]
    : [identity.locator.remoteUrl, identity.webUrl];
  for (const address of addresses) {
    const url = address === undefined ? null : parseUrl(address);
    if (url?.protocol === "http:" || url?.protocol === "https:") {
      return parseUrl(`https://${url.host}`)?.port ?? null;
    }
  }
  return null;
}

const isOnAnotherPort = (identity: RepositoryIdentity, port: string) =>
  (webPortOf(identity) ?? port) !== port;

type LinkableProject = {
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly archivedAt?: string | null | undefined;
};

/** The open checkouts under the link's repository key, on any port. */
function checkoutsOf<P extends LinkableProject>(
  projects: ReadonlyArray<P>,
  repository: PromptLinkRepository,
): Array<P & { readonly repositoryIdentity: RepositoryIdentity }> {
  const hosts = [repository.host, ...(PROMPT_LINK_REPOSITORY_MIRRORS[repository.host] ?? [])];
  const keys = new Set(hosts.map((host) => repositoryKey(`${host}/${repository.path}`)));
  return projects.filter(
    (project): project is P & { readonly repositoryIdentity: RepositoryIdentity } =>
      project.archivedAt == null &&
      project.repositoryIdentity != null &&
      keys.has(repositoryKey(repositoryGroupingKeyOf(project.repositoryIdentity))),
  );
}

/** The repository a link from one of its checkouts names, with the web port the checkout uses. */
export function promptLinkRepositoryOf(identity: RepositoryIdentity): PromptLinkRepository | null {
  const key = sourceControlClients.canonicalRepositoryKey(repositoryGroupingKeyOf(identity));
  const [host = "", ...path] = key.split("/");
  const port = webPortOf(identity);
  return promptLinkSourceControl.repository(
    `https://${host}${port ? `:${port}` : ""}/${path.join("/")}`,
  );
}

/**
 * The repository's projects in the order given. Callers pass projects most recently active
 * first and open the first, so the user lands where they last worked. A checkout whose web port
 * is known and is not the link's belongs to another server on that hostname.
 */
export function findPromptLinkProjects<P extends LinkableProject>(
  projects: ReadonlyArray<P>,
  repository: PromptLinkRepository,
): P[] {
  const port = parseUrl(repository.url)?.port ?? "";
  const checkouts = checkoutsOf(projects, repository);
  const matches = checkouts.filter((project) => !isOnAnotherPort(project.repositoryIdentity, port));
  if (matches.length > 0 || port !== "") return matches;
  // A link copied from a checkout whose web port was unknown, or by an older version, names no
  // port. It is that server's while every checkout of the repository is on one port.
  const ports = new Set(checkouts.map((project) => webPortOf(project.repositoryIdentity)));
  return ports.size === 1 ? checkouts : [];
}

/**
 * Whether automatic machine routing could move a new thread on `project`, one of the link's
 * projects, to another server's checkout: it reaches the group's checkout on every machine, and
 * the group's key has no port.
 */
export function promptLinkProjectMustStay<TProject extends EnvironmentProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
  repository: PromptLinkRepository,
  settings: ProjectGroupingSettings,
): boolean {
  // A link without a port may have opened a checkout on one.
  const port =
    (project.repositoryIdentity && webPortOf(project.repositoryIdentity)) ??
    parseUrl(repository.url)?.port ??
    "";
  return selectGroupProjectPerEnvironment(project, projects, settings, { sameFolder: true }).some(
    (member) =>
      member.repositoryIdentity != null && isOnAnotherPort(member.repositoryIdentity, port),
  );
}

/**
 * Whether a fresh clone of the link's repository must keep its thread: another server's checkout
 * shares its key, and the clone joins that checkout's group once its identity is read.
 */
export function promptLinkCloneMustStay(
  projects: ReadonlyArray<LinkableProject>,
  repository: PromptLinkRepository,
): boolean {
  const port = parseUrl(repository.url)?.port ?? "";
  return checkoutsOf(projects, repository).some((project) =>
    isOnAnotherPort(project.repositoryIdentity, port),
  );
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
