import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type InboxListResult,
} from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { getClientSettings } from "~/hooks/useSettings";
import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { pullRequestEnvironment, useInboxLists } from "~/state/pullRequests";
import { formatEnvironmentQueryError } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { hasDesktopNotifications, hasNotificationSound } from "~/threadNotifications";
import {
  groupInboxItems,
  inboxItems,
  InboxHistory,
  type InboxItem,
  InboxSettingsSchema,
  updateInboxHistory,
  rememberInboxPings,
  rememberInboxEdits,
} from "./inbox";
import { useInboxPrefetch } from "./InboxOffline";

const loadChanges = () => import("./InboxChanges");

function usePreferences() {
  const gt = useGT();
  return useLocalStorage(
    "t3.inbox.settings",
    {
      groups: [{ id: "inbox", name: gt`Inbox`, notify: true, count: true }],
      fallbackGroupId: "inbox",
      rules: [],
      ownPullRequests: false,
      ownIssues: false,
      backgroundSync: false,
    },
    InboxSettingsSchema,
  );
}

function inboxSuggestions(results: ReadonlyArray<readonly [EnvironmentId, InboxListResult]>) {
  const repositories = new Set<string>();
  const organizations = new Set<string>();
  const authors = new Set<string>();
  const avatarUrls = new Map<string, string>();
  for (const [, { viewer, entries }] of results) {
    authors.add(viewer);
    for (const { author, repository, authorAvatarUrl } of entries) {
      if (author) authors.add(author);
      if (author && authorAvatarUrl) avatarUrls.set(author.toLowerCase(), authorAvatarUrl);
      repositories.add(repository);
      const owner = repository.split("/")[0];
      if (owner) organizations.add(owner);
    }
  }
  return {
    avatarUrls,
    authors: [...authors].sort(),
    organizations: [...organizations].sort(),
    repositories: [...repositories].sort(),
  };
}

function useInboxData(active: boolean, inSettings: boolean) {
  const gt = useGT();
  const [settings, updateSettings] = usePreferences();
  const [history, updateHistory] = useLocalStorage("t3.inbox.history", {}, InboxHistory);
  const { environments, networkStatus } = useEnvironments();
  const connected = useConnectedEnvironmentIds();
  const supported = environments.filter(
    ({ environmentId, serverConfig }) =>
      connected.includes(environmentId) && serverConfig?.environment.capabilities.githubInbox,
  );
  const allowed = useEnvironmentsWithScope(supported, AuthSourceControlWriteScope);
  const [pages, setPages] = useState<ReadonlyMap<EnvironmentId, number>>(new Map());
  const { ownPullRequests, ownIssues, backgroundSync } = settings;
  const pagingKey = JSON.stringify([active, ownPullRequests, ownIssues, ...allowed]);
  const [previousKey, setPreviousKey] = useState(pagingKey);
  if (pagingKey !== previousKey) {
    setPreviousKey(pagingKey);
    setPages(new Map());
  }
  const enabled = active || backgroundSync;
  const targets = enabled
    ? [...allowed].flatMap((environmentId) =>
        Array.from({ length: active ? (pages.get(environmentId) ?? 1) : 1 }, (_, index) => ({
          environmentId,
          input: { ownPullRequests, ownIssues, page: index + 1 },
        })),
      )
    : [];
  const query = useInboxLists(targets);
  const failed = new Set(query.failed.map((target) => target.environmentId));
  // A later page may still belong to the previous account while its refresh is pending.
  const accounts = new Map<EnvironmentId, string>();
  const exhausted = new Set<EnvironmentId>();
  const live = query.values.filter(([id, result]) => {
    if (failed.has(id) || exhausted.has(id)) return false;
    if (!accounts.has(id)) accounts.set(id, result.accountId);
    if (accounts.get(id) !== result.accountId) return false;
    if (!result.hasMore) exhausted.add(id);
    return true;
  });
  const offline = backgroundSync && networkStatus === "offline" && !live.length;
  const [saved, setSaved] = useState<typeof live>([]);
  const [snapshot, setSnapshot] = useState<typeof query.values | null>(null);
  if ((backgroundSync && snapshot !== query.values) || (!backgroundSync && snapshot !== null)) {
    setSnapshot(backgroundSync ? query.values : null);
    if (!backgroundSync) setSaved([]);
    else if (networkStatus !== "offline" && !query.isPending) {
      const seen = new Set<EnvironmentId>();
      setSaved(live.filter(([id]) => !seen.has(id) && seen.add(id)));
    }
  }
  const results = offline
    ? saved.filter(([id]) => environments.some(({ environmentId }) => environmentId === id))
    : live;
  const lastPages = new Map(results);
  const missingNotifications = new Set<string>();
  const incompleteAccounts = new Set<string>();
  for (const [, result] of results) {
    if (result.partial) incompleteAccounts.add(result.accountId);
    if (result.partial?.notifications) missingNotifications.add(result.accountId);
  }
  const partial = incompleteAccounts.size > 0 || (failed.size > 0 && results.length > 0);
  const items = inboxItems(results, history);
  const rememberPings = useEffectEvent(() => {
    if (rememberInboxPings(history, items) !== history) {
      updateHistory((current) => rememberInboxPings(current, items));
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist newly observed GitHub reasons across refreshes and tabs.
  useEffect(() => {
    if (query.values.length > 0) rememberPings();
  }, [query.values]);
  useInboxPrefetch(items, backgroundSync, offline);
  const sections = groupInboxItems(settings, items);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);
  const markDone = useAtomCommand(pullRequestEnvironment.inboxDone);
  function canMarkDone(item: InboxItem) {
    if (offline) return false;
    if (item.threadId !== null) return true;
    // An authored result can precede its GitHub notification by several pages.
    const last = lastPages.get(item.environmentId);
    return (
      !!last &&
      !query.isPending &&
      !missingNotifications.has(item.accountId) &&
      !(last.notificationsHaveMore ?? last.hasMore)
    );
  }
  async function done(item: InboxItem) {
    if (pending.has(item.id) || !canMarkDone(item)) return;
    setFailure(null);
    if (item.threadId !== null) {
      setPending((ids) => new Set(ids).add(item.id));
      const result = await markDone({
        environmentId: item.environmentId,
        input: { threadId: item.threadId, expectedAccountId: item.accountId },
      });
      setPending((ids) => {
        const next = new Set(ids);
        next.delete(item.id);
        return next;
      });
      if (result._tag === "Failure") {
        setFailure(formatEnvironmentQueryError(result.cause));
        return;
      }
    }
    updateHistory((current) => updateInboxHistory(current, item, "done"));
    if (item.type === "pullRequest" && item.projectId && item.headOid) {
      const edits = await loadChanges()
        .then(({ readInboxEdits }) => readInboxEdits(item))
        .catch(() => null);
      if (edits) updateHistory((current) => rememberInboxEdits(current, item, edits));
    }
  }
  function later(item: InboxItem) {
    updateHistory((current) => updateInboxHistory(current, item, "later"));
  }
  function refresh() {
    if (query.isPending) return false;
    setFailure(null);
    if (inSettings && pages.size > 0) {
      setPages(new Map());
      query.refresh(targets.filter(({ input }) => input.page === 1));
    } else {
      query.refresh();
    }
    return true;
  }

  useLiveRefresh(refresh, { enabled: active && !backgroundSync, intervalMs: 120_000 });
  const refreshFirstPage = useEffectEvent(() => {
    if (!query.isPending) query.refresh(targets.filter(({ input }) => input.page === 1));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only opted-in devices refresh GitHub while the app is in the background.
  useEffect(() => {
    if (!backgroundSync) return;
    const timer = setInterval(refreshFirstPage, 120_000);
    return () => clearInterval(timer);
  }, [backgroundSync]);

  const more = offline
    ? []
    : [...lastPages].filter(([id, page]) => page.hasMore && (pages.get(id) ?? 1) < 1000);
  function loadMore() {
    if (query.isPending) return;
    setPages((current) => {
      const next = new Map(current);
      for (const [id] of more) next.set(id, (current.get(id) ?? 1) + 1);
      return next;
    });
  }
  const advance = useEffectEvent(loadMore);
  const nextCountPage =
    inSettings &&
    more.length > 0 &&
    !query.isPending &&
    !partial &&
    query.values.length === targets.length &&
    query.values.every(([id, page]) => exhausted.has(id) || accounts.get(id) === page.accountId)
      ? targets.length
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drain GitHub pages sequentially for settings totals, never for background polling.
  useEffect(() => {
    if (nextCountPage === null) return;
    const timer = setTimeout(advance, ownIssues || ownPullRequests ? 2_000 : 250);
    return () => clearTimeout(timer);
  }, [nextCountPage, ownIssues, ownPullRequests]);
  const error = offline
    ? null
    : (failure ??
      query.error?.message ??
      (missingNotifications.size > 0
        ? gt`GitHub notifications are unavailable. Refresh before marking your own items done.`
        : partial
          ? gt`Some GitHub data is unavailable. Refresh to retry.`
          : null) ??
      (allowed.size === 0 && active
        ? gt`Connect to an environment with GitHub inbox access.`
        : null));
  return {
    ...sections,
    accounts: [...new Set(accounts.values())],
    hasFailedSources: failed.size > 0 || partial,
    partial:
      partial || results.some(([, result]) => result.truncated || (offline && result.hasMore)),
    incompleteAccounts,
    canMarkDone,
    suggestions: inboxSuggestions(inSettings ? results : []),
    pages,
    offline,
    available: allowed.size > 0 || results.length > 0,
    settings,
    updateSettings,
    pending,
    done,
    later,
    refresh,
    loading: query.isPending,
    error,
    loadMore: more.length ? loadMore : null,
  };
}

type InboxData = ReturnType<typeof useInboxData>;
const InboxContext = createContext<InboxData | null>(null);

export function InboxProvider({ children }: { children: ReactNode }) {
  const view = useLocation({
    select: ({ pathname }) =>
      /^\/settings\/inbox\/?$/.test(pathname)
        ? "settings"
        : /^\/inbox\/?$/.test(pathname)
          ? "inbox"
          : null,
  });
  const active = view !== null;
  const data = useInboxData(active, view === "settings");
  const navigate = useNavigate();
  const lastSeen = useRef(new Map<string, Map<string, number>>());
  const previousPages = useRef(data.pages);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Send OS notifications only for activity newer than the first snapshot of each account.
  useEffect(() => {
    if (!active && !data.settings.backgroundSync) {
      lastSeen.current.clear();
      return;
    }
    if (data.loading || data.offline) return;
    const mode = getClientSettings().notificationMode;
    const canNotify =
      hasDesktopNotifications(mode) &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      !document.hasFocus();
    // Loading more pages or changing the authored-item filters can surface old items.
    const changedPages = previousPages.current !== data.pages;
    previousPages.current = data.pages;
    // An unchanged item can drop off the first page and return after another item is cleared.
    const latest = new Map(data.hasFailedSources ? lastSeen.current : undefined);
    for (const id of data.accounts) {
      if (!data.incompleteAccounts.has(id)) latest.set(id, lastSeen.current.get(id) ?? new Map());
    }
    for (const { group, items } of data.groups) {
      for (const item of items) {
        const versions = latest.get(item.accountId);
        if (!versions || data.incompleteAccounts.has(item.accountId)) continue;
        const timestamp = Date.parse(item.updatedAt);
        const before = versions.get(item.id);
        versions.delete(item.id);
        versions.set(item.id, Math.max(before ?? timestamp, timestamp));
        const isNew =
          before === undefined
            ? lastSeen.current.has(item.accountId) && !changedPages
            : timestamp > before;
        if (!canNotify || !group.notify || !isNew) continue;
        try {
          const alert = new Notification(group.name, {
            body: item.repository + ": " + item.title,
            tag: item.id,
            silent: !hasNotificationSound(mode),
          });
          alert.addEventListener("click", () => {
            alert.close();
            window.focus();
            void window.desktopBridge?.revealWindow().catch(() => undefined);
            void navigate({ to: "/inbox" });
          });
        } catch {
          // Some browsers expose Notification but reject desktop presentation.
        }
      }
    }
    const limit = 5_000 + data.groups.reduce((total, { items }) => total + items.length, 0);
    for (const versions of latest.values()) {
      if (versions.size <= limit) continue;
      for (const id of versions.keys()) {
        versions.delete(id);
        if (versions.size <= limit) break;
      }
    }
    lastSeen.current = latest;
  }, [
    active,
    data.accounts,
    data.groups,
    data.loading,
    data.offline,
    data.settings.backgroundSync,
    data.pages,
    data.hasFailedSources,
    data.incompleteAccounts,
    navigate,
  ]);
  return <InboxContext value={data}>{children}</InboxContext>;
}

export function useInbox() {
  const value = useContext(InboxContext);
  if (!value) throw new Error("InboxProvider is missing");
  return value;
}

export function useInboxActivity(
  environmentId: EnvironmentId,
  repository: string | null,
  number: number,
) {
  const inbox = useContext(InboxContext);
  if (!inbox || !repository) return null;
  for (const { items } of inbox.groups) {
    const match = items.find(
      (item) =>
        item.environmentId === environmentId &&
        item.number === number &&
        item.repository.toLowerCase() === repository.toLowerCase(),
    );
    if (match) return { viewer: match.viewer, doneAt: match.doneAt };
  }
  return null;
}

export function useInboxSettings() {
  const {
    settings,
    updateSettings,
    counts,
    suggestions,
    partial,
    loading,
    error,
    available,
    loadMore,
  } = useInbox();
  return {
    settings,
    updateSettings,
    counts,
    suggestions,
    partial,
    loading,
    error,
    available,
    hasMore: !!loadMore,
  };
}

export function useInboxNavigation() {
  const data = useContext(InboxContext);
  return {
    available: data?.available ?? false,
    count: data?.count ?? 0,
    hasMore: !!data?.loadMore || !!data?.partial,
  };
}
