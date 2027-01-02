import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf, type RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PullRequestLinkedThreadsResult } from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import { resolveSelectableModel, type SelectableModelOption } from "@t3tools/shared/model";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  readPrompt,
  type NewThreadLink,
  type PromptLinkPullRequest,
  type PromptLinkRepository,
  type PromptLinkResult,
  type PromptLinkSourceControl,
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
function repositoryUrlOf(value: string, kind?: SourceControlProviderKind): string {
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
  return sourceControlClients.repositoryUrlFromPage(value, kind) ?? value;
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

type PromptLinkProject = { readonly repositoryIdentity?: RepositoryIdentity | null | undefined };

interface PromptLinkHosts {
  /** Each vouches for the host it is on. */
  readonly projects?: ReadonlyArray<PromptLinkProject> | undefined;
  /** Also read a host nothing vouches for, for a caller that cannot see the projects yet. */
  readonly anyHost?: boolean | undefined;
}

/**
 * A host whose hostname does not name it, such as a self-hosted Forgejo, is vouched for by a
 * project on it. An SSH alias names another host than the web URL the server resolved. Another
 * port is another server, but a link without one may come from a key, which has none.
 */
function vouchedKind(value: string, projects: ReadonlyArray<PromptLinkProject> = []) {
  const link = parseUrl(value);
  if (link === null || sourceControlClients.recognizeRemote(value)?.kind !== "unknown") {
    return undefined;
  }
  let otherwise: SourceControlProviderKind | undefined;
  for (const { repositoryIdentity: identity } of projects) {
    if (identity?.provider === undefined || identity.provider === "unknown") continue;
    if (
      identity.canonicalKey.split("/")[0]?.toLowerCase() !== link.hostname &&
      parseUrl(identity.webUrl ?? "")?.hostname !== link.hostname
    ) {
      continue;
    }
    // The provider is the primary remote's, so the port must be too, not a fork origin's.
    const { origin: _origin, ...primary } = identity;
    const authority = remoteAuthorityOf(primary);
    if (authority === link.host) return identity.provider;
    if (link.port === "" || authority === null) otherwise ??= identity.provider;
  }
  return otherwise;
}

function readRepository(
  value: string,
  { projects, anyHost }: PromptLinkHosts,
): PromptLinkRepository | null {
  const vouched = vouchedKind(value, projects);
  // An issue's page reduces to its repository on some hosts; a link naming one is a mistake.
  if (sourceControlClients.parseIssueUrl(value, vouched) !== null) return null;
  let url: URL;
  try {
    url = new URL(repositoryUrlOf(value, vouched));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() === "www.github.com") url.hostname = "github.com";
  // A link may only clone from a host T3 Code knows.
  const recognized = sourceControlClients.recognizeRemote(url.href)?.kind ?? "unknown";
  const kind = recognized === "unknown" ? (vouched ?? "unknown") : recognized;
  if (kind === "unknown" && !anyHost) return null;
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
  return kind === "unknown" || isRepositoryRoot(kind, host, path, webUrl)
    ? { host, path, url: webUrl }
    : null;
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
const promptLinkSourceControl = (hosts: PromptLinkHosts): PromptLinkSourceControl => ({
  repository: (value) => {
    const repository = readRepository(value, hosts);
    return repository && withCloneUrl(repository);
  },
  pullRequest: (value) => {
    const parsed = sourceControlClients.parseChangeRequestUrl(value);
    if (parsed === null) return null;
    const { definition, link } = parsed;
    const repository = readRepository(value, hosts);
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

/**
 * The web server the checkout's own remote names. An SSH remote names none, so the web URL the
 * server resolved for the primary remote says it, but not for a fork: its own server may differ.
 */
function remoteAuthorityOf(identity: RepositoryIdentity): string | null {
  const url = parseUrl((identity.origin ?? identity.locator).remoteUrl ?? "");
  if (url?.protocol === "https:" || url?.protocol === "http:") return url.host.toLowerCase();
  return identity.origin === undefined
    ? (parseUrl(identity.webUrl ?? "")?.host.toLowerCase() ?? null)
    : null;
}

/**
 * The checkout's own repository where its key lacks part of the web address: a path (`/git`), a
 * port, or a hostname other than SSH's. Only the web URL the server resolved for the primary remote
 * says those. A fork cloned over SSH from the same server borrows the path in front of its
 * upstream's repository, which is as deep as its own.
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
    (mount.length === 0 && host === web.host.toLowerCase()) ||
    host !== primaryHost ||
    canonicalRepositoryPath(upstream.join("/")) !==
      canonicalRepositoryPath(primary.slice(-own.length).join("/"))
  ) {
    return null;
  }
  const path = [...mount, ...(identity.origin ? own : upstream)].join("/");
  return {
    host: web.hostname.toLowerCase(),
    authority: web.host.toLowerCase(),
    path,
    url: `${web.origin}/${path}`,
  };
}

/** The repository a link to work in this checkout names, or null when no link can name it. */
export function promptLinkRepositoryOf(
  identity: RepositoryIdentity | null | undefined,
): PromptLinkRepository | null {
  if (identity == null) return null;
  const sourceControl = promptLinkSourceControl({ projects: [{ repositoryIdentity: identity }] });
  const mounted = mountedRepositoryOf(identity);
  if (mounted !== null) {
    const repository = sourceControl.repository(mounted.url);
    if (repository?.path === mounted.path) return repository;
  }
  const key = sourceControlClients.canonicalRepositoryKey(repositoryGroupingKeyOf(identity));
  // Keys carry no port.
  const [host = ""] = key.split("/");
  const authority = remoteAuthorityOf(identity);
  return sourceControl.repository(
    `https://${authority?.startsWith(`${host}:`) ? authority : host}${key.slice(host.length)}`,
  );
}

export function parseNewThreadLink(
  search: string,
  resolve: M = mSource,
  options: PromptLinkFormatOptions & PromptLinkHosts = {},
): PromptLinkResult<NewThreadLink> {
  return parseNewThreadLinkWith(search, promptLinkSourceControl(options), resolve, options);
}

/** Whether a `/new` prompt link opens a "No project" draft directly instead of matching a repo or PR. */
export function newThreadLinkNeedsScratchProject(search: string): boolean {
  const params = new URLSearchParams(search);
  if (params.has("pr") || params.has("repo")) return false;
  const prompt = readPrompt(params);
  return prompt.ok && prompt.value !== null;
}

/**
 * Holds a pending `/new` prompt link until its screen is focused and the state it needs has
 * settled. Links that open a "No project" draft also wait for disconnected environments' cached
 * server configs and shells to finish loading; repo and PR links keep waiting only for shells to settle.
 */
export function createPendingNewTaskPromptLink(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly shellsSettledAtom: Atom.Atom<boolean>;
  readonly offlineScratchReadyAtom: Atom.Atom<boolean>;
  readonly label?: string;
}) {
  const scratchReadyAtom = Atom.make((get) => {
    // Read both so cached loads start while shells are still settling.
    const shellsSettled = get(input.shellsSettledAtom);
    const offlineScratchReady = get(input.offlineScratchReadyAtom);
    return shellsSettled && offlineScratchReady;
  }).pipe(Atom.withLabel(input.label ?? "prompt-link-scratch-ready"));

  const readyAtomFor = (search: string) =>
    newThreadLinkNeedsScratchProject(search) ? scratchReadyAtom : input.shellsSettledAtom;

  let pending: string | null = null;
  let waitingAtom: Atom.Atom<boolean> | null = null;
  let stopWaiting: (() => void) | null = null;
  let onReadyCallback: (() => void) | null = null;

  const clearWait = () => {
    stopWaiting?.();
    stopWaiting = null;
    waitingAtom = null;
    onReadyCallback = null;
  };

  const drop = () => {
    pending = null;
    clearWait();
  };

  const subscribe = (atom: Atom.Atom<boolean>, onReady: () => void) => {
    onReadyCallback = onReady;
    if (waitingAtom === atom && stopWaiting !== null) return;
    stopWaiting?.();
    waitingAtom = atom;
    stopWaiting = input.registry.subscribe(atom, (ready) => {
      if (ready) onReadyCallback?.();
    });
  };

  return {
    scratchReadyAtom,
    hasPending: () => pending !== null,
    take: (search: string, options?: { readonly keepWaiting?: boolean }) => {
      const wasWaiting = options?.keepWaiting === true && stopWaiting !== null;
      const savedOnReady = wasWaiting ? onReadyCallback : null;
      if (!wasWaiting) clearWait();
      pending = search;
      if (savedOnReady !== null) {
        const atom = readyAtomFor(search);
        subscribe(atom, savedOnReady);
        if (input.registry.get(atom)) queueMicrotask(() => onReadyCallback?.());
      }
    },
    step: (screenOnStack: boolean, onReady: () => void): string | null => {
      if (pending === null) return null;
      if (!screenOnStack) {
        drop();
        return null;
      }
      const atom = readyAtomFor(pending);
      if (input.registry.get(atom)) {
        const resolved = pending;
        drop();
        return resolved;
      }
      subscribe(atom, onReady);
      return null;
    },
  };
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
export function findPromptLinkProjects<
  P extends {
    readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
    readonly archivedAt?: string | null | undefined;
  },
>(projects: ReadonlyArray<P>, repository: PromptLinkRepository): P[] {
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
  const kind =
    vouchedKind(repository.url, projects) ??
    sourceControlClients.recognizeRemote(repository.url)?.kind;
  if (exact.length > 0 || kind !== "forgejo") return exact;
  const linkedPath = `/${canonicalRepositoryPath(repository.path)}`;
  return projects.filter(({ archivedAt, repositoryIdentity: identity }) => {
    if (archivedAt != null || identity == null) return false;
    if (!sshRemoteOf(identity)) return false;
    const [host, ...path] = repositoryKey(repositoryGroupingKeyOf(identity)).split("/");
    // The web URL and provider are the primary remote's. On another host they say nothing of this
    // server.
    const primaryHere =
      identity.origin === undefined || identity.canonicalKey.split("/")[0] === host;
    const { provider = "unknown", webUrl } = identity;
    if (primaryHere && (webUrl !== undefined || !["unknown", "forgejo"].includes(provider))) {
      return false;
    }
    return host === repository.host && linkedPath.endsWith(`/${path.join("/")}`);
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
