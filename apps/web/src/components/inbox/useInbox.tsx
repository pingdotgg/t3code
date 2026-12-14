import { AuthSourceControlWriteScope, type EnvironmentId } from "@t3tools/contracts";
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
} from "./inbox";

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

function useInboxData(active: boolean) {
  const gt = useGT();
  const [settings, updateSettings] = usePreferences();
  const [history, updateHistory] = useLocalStorage("t3.inbox.history", {}, InboxHistory);
  const { environments } = useEnvironments();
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
  const results = query.values.filter(([id, result]) => {
    if (failed.has(id)) return false;
    if (!accounts.has(id)) accounts.set(id, result.accountId);
    return accounts.get(id) === result.accountId;
  });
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
  const sections = groupInboxItems(settings, items);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);
  const markDone = useAtomCommand(pullRequestEnvironment.inboxDone);
  async function done(item: InboxItem) {
    if (pending.has(item.id)) return;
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
  }
  function later(item: InboxItem) {
    updateHistory((current) => updateInboxHistory(current, item, "later"));
  }
  function refresh() {
    if (query.isPending) return false;
    setFailure(null);
    query.refresh();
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

  const lastPages = new Map(results);
  const more = [...lastPages].filter(([id, page]) => page.hasMore && (pages.get(id) ?? 1) < 1000);
  function loadMore() {
    if (query.isPending) return;
    setPages((current) => {
      const next = new Map(current);
      for (const [id] of more) next.set(id, (current.get(id) ?? 1) + 1);
      return next;
    });
  }
  const error =
    failure ??
    query.error?.message ??
    (allowed.size === 0 && active ? gt`Connect to an environment with GitHub inbox access.` : null);
  return {
    ...sections,
    accounts: [...new Set(accounts.values())],
    hasFailedSources: failed.size > 0,
    pages,
    available: allowed.size > 0,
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
  const active = useLocation({
    select: ({ pathname }) => /^\/(settings\/)?inbox\/?$/.test(pathname),
  });
  const data = useInboxData(active);
  const navigate = useNavigate();
  const lastSeen = useRef(new Map<string, Map<string, number>>());
  const previousPages = useRef(data.pages);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Send OS notifications only for activity newer than the first snapshot of each account.
  useEffect(() => {
    if (!active && !data.settings.backgroundSync) {
      lastSeen.current.clear();
      return;
    }
    if (data.loading) return;
    const mode = getClientSettings().notificationMode;
    const canNotify =
      hasDesktopNotifications(mode) &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      !document.hasFocus();
    // Loading more pages or changing the authored-item filters can surface old items.
    const changedPages = previousPages.current !== data.pages;
    previousPages.current = data.pages;
    // Keep unavailable sources' baselines until their next successful refresh.
    const latest = new Map(data.hasFailedSources ? lastSeen.current : undefined);
    for (const id of data.accounts) {
      if (!latest.has(id)) latest.set(id, new Map());
    }
    for (const { group, items } of data.groups) {
      for (const item of items) {
        const timestamp = Date.parse(item.updatedAt);
        const account = lastSeen.current.get(item.accountId);
        const before = account?.get(item.id);
        latest.get(item.accountId)?.set(item.id, Math.max(before ?? timestamp, timestamp));
        const isNew = before === undefined ? account && !changedPages : timestamp > before;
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
    lastSeen.current = latest;
  }, [
    active,
    data.accounts,
    data.groups,
    data.loading,
    data.settings.backgroundSync,
    data.pages,
    data.hasFailedSources,
    navigate,
  ]);
  return <InboxContext value={data}>{children}</InboxContext>;
}

export function useInbox() {
  const value = useContext(InboxContext);
  if (!value) throw new Error("InboxProvider is missing");
  return value;
}

export function useInboxSettings() {
  const { settings, updateSettings, counts } = useInbox();
  return { settings, updateSettings, counts };
}

export function useInboxNavigation() {
  const data = useContext(InboxContext);
  return {
    available: data?.available ?? false,
    count: data?.count ?? 0,
    hasMore: !!data?.loadMore,
  };
}
