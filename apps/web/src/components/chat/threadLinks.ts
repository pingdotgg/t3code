import {
  IssueTrackerKind,
  issueTrackerBindingScopes,
  type IssueRef,
  type IssueTrackerConnectionList,
  type OrchestrationV2ProjectedTurnItem,
  type ProjectId,
} from "@t3tools/contracts";

export type ThreadLinkKind = "pull" | "jira";

export interface ThreadLink {
  readonly url: string;
  readonly kind: ThreadLinkKind;
  readonly label: string;
}

const URL_PATTERN = /https?:\/\/[^\s<>()[\]{}"'`|]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?*_~]+$/;
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

/** A GitHub pull request or Jira issue link, keyed by a canonical URL so `/pull/1/files` and `/pull/1` are one entry. */
export function classifyThreadLink(raw: string): ThreadLink | null {
  let url: URL;
  try {
    url = new URL(raw.replace(TRAILING_PUNCTUATION, ""));
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);

  if (host === "github.com" || host === "www.github.com") {
    const [owner, repo, type, id] = segments;
    if (!owner || !repo || type !== "pull" || !id || !/^\d+$/.test(id)) return null;
    const repoPath = `${owner}/${repo}`;
    return {
      kind: "pull",
      label: `${repoPath}#${id}`,
      url: `https://github.com/${repoPath}/pull/${id}`,
    };
  }

  const browse = segments.indexOf("browse");
  const key =
    (browse >= 0 ? segments[browse + 1] : undefined) ?? url.searchParams.get("selectedIssue");
  if (key && JIRA_KEY.test(key)) {
    const base = browse >= 0 ? `/${segments.slice(0, browse).join("/")}` : "";
    return {
      kind: "jira",
      label: key,
      url: `${url.origin}${base.replace(/\/$/, "")}/browse/${key}`,
    };
  }
  return null;
}

const JIRA_TRACKER = IssueTrackerKind.make("jira");
const JIRA_CLOUD_HOST = "atlassian.net";

export function resolveJiraIssueRef(input: {
  readonly url: string;
  readonly projectIds: ReadonlyArray<ProjectId>;
  readonly preferredProjectId: ProjectId | undefined;
  readonly trackers: IssueTrackerConnectionList | undefined;
}): IssueRef | null {
  const link = classifyThreadLink(input.url);
  if (link?.kind !== "jira" || input.trackers === undefined) return null;
  const url = new URL(link.url);
  const site = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !site.endsWith(`.${JIRA_CLOUD_HOST}`)) return null;
  const accounts = new Set(
    [...input.trackers.trackers, ...(input.trackers.accounts ?? [])]
      .filter(
        (connection) =>
          connection.tracker === JIRA_TRACKER &&
          connection.account !== null &&
          connection.workspace?.toLowerCase() === site,
      )
      .map((connection) => connection.accountId ?? null),
  );
  if (accounts.size === 0) return null;
  const scope = link.label.slice(0, link.label.lastIndexOf("-"));
  const bindings = { ...input.trackers.bindings, ...input.trackers.accountBindings };
  const onJira = input.projectIds.flatMap((id) => {
    const binding = bindings[id];
    return binding?.tracker === JIRA_TRACKER ? [{ id, binding }] : [];
  });
  const readable = onJira.filter(({ binding }) => accounts.has(binding.accountId ?? null));
  const preferFirst = (ids: ReadonlyArray<ProjectId>) =>
    ids.find((id) => id === input.preferredProjectId) ?? ids[0];
  const ownScope = readable.filter(({ binding }) =>
    issueTrackerBindingScopes(binding).some((bound) => bound.toLowerCase() === scope.toLowerCase()),
  );
  const projectId =
    preferFirst(ownScope.map(({ id }) => id)) ??
    preferFirst(readable.map(({ id }) => id)) ??
    (onJira.length === 0 && accounts.has(null) ? preferFirst(input.projectIds) : undefined);
  if (projectId === undefined) return null;
  return { projectId, tracker: JIRA_TRACKER, host: JIRA_CLOUD_HOST, scope, key: link.label };
}

// Settled items keep their identity across updates, so each message is scanned once.
const linksByItem = new WeakMap<object, ReadonlyArray<ThreadLink>>();

function itemLinks(item: OrchestrationV2ProjectedTurnItem["item"]): ReadonlyArray<ThreadLink> {
  if (item.type !== "user_message" && item.type !== "assistant_message") return [];
  // A reply still streaming can end mid-URL.
  if (item.type === "assistant_message" && item.streaming) return [];
  let links = linksByItem.get(item);
  if (links === undefined) {
    links = (item.text.match(URL_PATTERN) ?? []).flatMap((raw) => classifyThreadLink(raw) ?? []);
    linksByItem.set(item, links);
  }
  return links;
}

/** GitHub pull request and Jira links from the thread's messages, most recently mentioned first. */
export function collectThreadLinks(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<ThreadLink> {
  const seen = new Set<string>();
  const result: ThreadLink[] = [];
  for (let index = items.length - 1; index >= 0; index--) {
    const links = itemLinks(items[index]!.item);
    for (let linkIndex = links.length - 1; linkIndex >= 0; linkIndex--) {
      const link = links[linkIndex]!;
      const key = link.kind === "pull" ? link.url.toLowerCase() : link.url;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(link);
    }
  }
  return result;
}
