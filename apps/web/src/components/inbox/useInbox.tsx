import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { type ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentAuthInvalidError,
  EnvironmentOperationForbiddenError,
} from "@t3tools/contracts/environmentHttp";
import { InboxError, type InboxListResult, InboxOutboxEntry } from "@t3tools/contracts/inbox";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { environmentCatalog } from "~/connection/catalog";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { getClientSettings, useClientSettings } from "~/hooks/useSettings";
import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { pullRequestEnvironment, useInboxLists } from "~/state/pullRequests";
import { formatEnvironmentQueryError } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { hasDesktopNotifications, hasNotificationSound } from "~/threadNotifications";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import {
  groupInboxItems,
  inboxItems,
  mentionedTeamTargets,
  inboxItemId,
  undoInboxDone,
  InboxHistory,
  type InboxItem,
  InboxSettingsSchema,
  updateInboxHistory,
  rememberInboxPings,
  rememberInboxEdits,
} from "./inbox";
import { useInboxPrefetch, useSavedInboxPages } from "./InboxOffline";

const loadChanges = () => import("./InboxChanges");

const accessError = Schema.is(
  Schema.Union([
    EnvironmentAuthInvalidError,
    EnvironmentOperationForbiddenError,
    EnvironmentScopeRequiredError,
  ]),
);
const isInboxError = Schema.is(InboxError);
const deviceAction = Schema.Struct({
  environmentId: EnvironmentId,
  accountId: Schema.String,
  entry: InboxOutboxEntry,
});
const deviceQueue = Schema.Array(deviceAction);
const queueTime = () => Date.now();
export function actionKey(
  environmentId: EnvironmentId,
  accountId: string,
  entry: InboxOutboxEntry,
) {
  return JSON.stringify([environmentId, accountId, entry.threadId, entry.updatedAt]);
}
const queuedKey = (action: typeof deviceAction.Type) =>
  actionKey(action.environmentId, action.accountId, action.entry);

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
      savePreviews: false,
    },
    InboxSettingsSchema,
  );
}

function inboxSuggestions(results: ReadonlyArray<readonly [EnvironmentId, InboxListResult]>) {
  const repositories = new Set<string>();
  const organizations = new Set<string>();
  const authors = new Set<string>();
  const teams = new Set<string>();
  const avatarUrls = new Map<string, string>();
  for (const [, { viewer, entries }] of results) {
    authors.add(viewer);
    for (const {
      author,
      repository,
      authorAvatarUrl,
      mentionedTeams,
      reviewRequestedTeams,
    } of entries) {
      for (const team of [...(mentionedTeams ?? []), ...(reviewRequestedTeams ?? [])])
        teams.add(team);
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
    teams: [...teams].sort(),
  };
}

export type InboxTab = { id: string; view: "timeline" | "code" | "changes" };
function useInboxData(active: boolean, inSettings: boolean) {
  const [tabs, setTabs] = useState<InboxTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openedProjects, setOpenedProjects] = useState<ReadonlyMap<EnvironmentId, ProjectId>>(
    new Map(),
  );
  const openProject = useAtomCommand(pullRequestEnvironment.inboxOpen);
  const gt = useGT();
  const m = useMessages();
  const [settings, updateSettings] = usePreferences();
  const [history, updateHistory] = useLocalStorage("t3.inbox.history", {}, InboxHistory);
  const [queued, setQueued] = useLocalStorage("t3.inbox.deferred", [], deviceQueue);
  const { environments } = useEnvironments();
  const networkStatus = useAtomValue(environmentCatalog.networkStatusValueAtom);
  const connected = useConnectedEnvironmentIds();
  const supported = environments.filter(
    ({ environmentId, serverConfig }) =>
      connected.includes(environmentId) && serverConfig?.environment.capabilities.githubInbox,
  );
  const allowed = useEnvironmentsWithScope(supported, AuthSourceControlWriteScope);
  const [pages, setPages] = useState<ReadonlyMap<EnvironmentId, number>>(new Map());
  const { ownPullRequests, ownIssues, backgroundSync } = settings;
  const mentionTeams = mentionedTeamTargets(settings);
  const pagingKey = JSON.stringify([ownPullRequests, ownIssues, ...allowed]);
  const [previousKey, setPreviousKey] = useState(pagingKey);
  if (pagingKey !== previousKey) {
    setPreviousKey(pagingKey);
    setPages(new Map());
  }
  const streaming = new Set(
    supported
      .filter(({ serverConfig }) => serverConfig?.environment.capabilities.githubInboxSync)
      .map((env) => env.environmentId),
  );
  const versioned = new Set(
    supported
      .filter(({ serverConfig }) => serverConfig?.environment.capabilities.githubInboxVersionedDone)
      .map((env) => env.environmentId),
  );
  const enabled = active || backgroundSync;
  const targets = [...allowed]
    .filter((id) => enabled || queued.some((action) => action.environmentId === id))
    .flatMap((environmentId) =>
      Array.from({ length: enabled ? (pages.get(environmentId) ?? 1) : 1 }, (_, index) => ({
        environmentId,
        input: {
          ownPullRequests,
          ownIssues,
          page: index + 1,
          ...(mentionTeams.length > 0 && { mentionTeams }),
          watch: streaming.has(environmentId),
        },
      })),
    );
  const query = useInboxLists(targets);
  const failed = new Set(query.failed.map((target) => target.environmentId));
  const accessLost = new Set<EnvironmentId>();
  const limited = new Map<EnvironmentId, number | null>();
  function pause(id: EnvironmentId, retryAt?: number) {
    const next = limited.get(id);
    if (!limited.has(id) || (retryAt !== undefined && (next == null || retryAt < next)))
      limited.set(id, retryAt ?? null);
  }
  for (const [target, cause] of query.failures) {
    if (isInboxError(cause) && cause.reason === "rate-limited")
      pause(target.environmentId, cause.retryAt);
    if (
      accessError(cause) ||
      (isInboxError(cause) && ["unavailable", "denied", "account-changed"].includes(cause.reason))
    )
      accessLost.add(target.environmentId);
  }
  // A gap or a still-refreshing page from another account ends the usable prefix.
  const accounts = new Map<EnvironmentId, string>();
  const exhausted = new Set<EnvironmentId>();
  const received = new Map<EnvironmentId, number>();
  const live: Array<readonly [EnvironmentId, InboxListResult]> = [];
  for (const [target, result] of query.answers) {
    const { environmentId: id, input } = target;
    if (accessLost.has(id) || exhausted.has(id)) continue;
    const page = input.page ?? 1;
    if (page !== (received.get(id) ?? 0) + 1) continue;
    if (page === 1) accounts.set(id, result.accountId);
    if (accounts.get(id) !== result.accountId) continue;
    received.set(id, page);
    if (!result.hasMore) exhausted.add(id);
    if (
      result.stale === "rate-limited" ||
      Object.values(result.partial ?? {}).includes("rate-limited")
    )
      pause(id, result.retryAt);
    live.push([id, result]);
  }
  const saved = useSavedInboxPages(live, {
    enabled: backgroundSync,
    ownPullRequests,
    ownIssues,
    pending: query.isPending,
    accessLost,
    savePreviews: settings.savePreviews === true,
  });
  const cached = saved.filter(
    ([id]) =>
      !connected.includes(id) ||
      (allowed.has(id) && failed.has(id) && !accounts.has(id) && !accessLost.has(id)),
  );
  const cachedIds = new Set(cached.map(([id]) => id));
  for (const id of accessLost) limited.delete(id);
  const offline =
    !live.length && ((cached.length > 0 && !limited.size) || networkStatus === "offline");
  const retryAt = Math.min(...[...limited.values()].filter((at) => at !== null));
  const deadline = Number.isFinite(new Date(retryAt).getTime()) ? retryAt : null;
  const passed = useDeadlinePassed(deadline);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const rateLimitNotice =
    offline || !limited.size
      ? null
      : deadline !== null && !passed
        ? gt`GitHub rate limit reached. Automatic retries resume at ${{ time: formatUpcomingTimestamp(new Date(deadline).toISOString(), timestampFormat, undefined, undefined, m) }}.`
        : gt`GitHub rate limit reached. The inbox will retry automatically.`;
  const results = [...live, ...cached];
  const firstPages = new Map<EnvironmentId, InboxListResult>();
  for (const [id, page] of results) if (!firstPages.has(id)) firstPages.set(id, page);
  const previewIds = new Set(cachedIds);
  if (backgroundSync) {
    for (const [id] of saved) if (firstPages.get(id)?.stale) previewIds.add(id);
  }
  const localKeys = new Set(queued.map(queuedKey));
  const sync = [...firstPages].map(([environmentId, page]) => ({
    environmentId,
    label: environments.find((env) => env.environmentId === environmentId)?.label ?? page.viewer,
    accountId: page.accountId,
    viewer: page.viewer,
    syncedAt: page.syncedAt,
    stale:
      page.stale ?? page.partial?.notifications ?? page.partial?.authored ?? page.partial?.authors,
    rateLimited: limited.has(environmentId),
    offline: cachedIds.has(environmentId) && !limited.has(environmentId),
    outbox: [
      ...queued
        .filter((row) => row.environmentId === environmentId && row.accountId === page.accountId)
        .map((row) => row.entry),
      ...(page.outbox ?? []).filter(
        (entry) => !localKeys.has(actionKey(environmentId, page.accountId, entry)),
      ),
    ],
  }));
  const lastPages = new Map(results);
  const missingNotifications = new Set<string>();
  const incompleteAccounts = new Set<string>();
  for (const [id, result] of results) {
    if (result.partial || result.stale || cachedIds.has(id) || failed.has(id))
      incompleteAccounts.add(result.accountId);
    if (result.partial?.notifications) missingNotifications.add(result.accountId);
  }
  const partial = incompleteAccounts.size > 0 || (failed.size > 0 && results.length > 0);
  const waiting = new Map(
    queued.map(({ accountId, entry }) => [
      inboxItemId(accountId, entry.repository ?? "", entry.number ?? 0, entry.threadId),
      entry.updatedAt,
    ]),
  );
  const items = inboxItems(results, history)
    .filter((item) => {
      const pendingAt = waiting.get(item.id);
      return !pendingAt || Date.parse(pendingAt) < Date.parse(item.updatedAt);
    })
    .map((item) =>
      item.projectId || !openedProjects.has(item.environmentId)
        ? item
        : { ...item, projectId: openedProjects.get(item.environmentId)! },
    );
  const rememberPings = useEffectEvent(() => {
    if (rememberInboxPings(history, items) !== history) {
      updateHistory((current) => rememberInboxPings(current, items));
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist newly observed GitHub reasons across refreshes and tabs.
  useEffect(() => {
    if (query.values.length > 0) rememberPings();
  }, [query.values]);
  useInboxPrefetch(
    items.filter(
      (item) =>
        !limited.has(item.environmentId) &&
        !cachedIds.has(item.environmentId) &&
        !firstPages.get(item.environmentId)?.stale,
    ),
    backgroundSync,
    offline,
  );
  const sections = groupInboxItems(settings, items);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);
  async function ensureProject(item: InboxItem) {
    if (
      item.type === "notification" ||
      item.projectId ||
      !versioned.has(item.environmentId) ||
      previewIds.has(item.environmentId)
    )
      return;
    const result = await openProject({
      environmentId: item.environmentId,
      input: { expectedAccountId: item.accountId },
    });
    if (result._tag === "Success")
      setOpenedProjects((old) => new Map(old).set(item.environmentId, result.value));
    else setFailure(formatEnvironmentQueryError(result.cause, m));
  }
  const markDone = useAtomCommand(pullRequestEnvironment.inboxDone);
  const manageOutbox = useAtomCommand(pullRequestEnvironment.inboxOutbox);
  const [acting, setActing] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const nextAction = queued.find(
    ({ environmentId, accountId, entry }) =>
      versioned.has(environmentId) && accounts.get(environmentId) === accountId && !entry.reason,
  );
  const nextKey = nextAction ? queuedKey(nextAction) : null;
  const flush = useEffectEvent(async () => {
    if (!nextAction || !nextKey) return;
    setSending(nextKey);
    const { environmentId, accountId, entry } = nextAction;
    const result = await markDone({
      environmentId,
      input: {
        threadId: entry.threadId,
        expectedAccountId: accountId,
        updatedAt: entry.updatedAt,
        ...(entry.repository !== undefined && { repository: entry.repository }),
        ...(entry.number !== undefined && { number: entry.number }),
      },
    });
    setQueued((current) =>
      current.flatMap((row): readonly (typeof deviceAction.Type)[] => {
        if (queuedKey(row) !== nextKey) return [row];
        return result._tag === "Success"
          ? []
          : [{ ...row, entry: { ...row.entry, reason: "failed", retryAt: null } }];
      }),
    );
    setSending(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Replay device actions only on a verified connection that supports versioned Done.
  useEffect(() => {
    if (sending || !nextKey) return;
    const timer = setTimeout(flush, 250);
    return () => clearTimeout(timer);
  }, [sending, nextKey]);
  function restore(expectedAccountId: string, entry: InboxOutboxEntry) {
    if (entry.repository && entry.number !== undefined) {
      const id = inboxItemId(expectedAccountId, entry.repository, entry.number, entry.threadId);
      updateHistory((current) => undoInboxDone(current, id, entry.updatedAt));
    }
  }
  async function outboxAction(
    environmentId: EnvironmentId,
    expectedAccountId: string,
    entry: InboxOutboxEntry,
    action: "retry" | "discard",
  ) {
    const key = actionKey(environmentId, expectedAccountId, entry);
    if (localKeys.has(key)) {
      if (key === sending) return;
      setQueued((current) =>
        current.flatMap((row) => {
          if (queuedKey(row) !== key) return [row];
          const { reason: _reason, ...pendingEntry } = row.entry;
          return action === "discard"
            ? []
            : [{ ...row, entry: { ...pendingEntry, retryAt: queueTime() } }];
        }),
      );
      if (action === "discard") restore(expectedAccountId, entry);
      return;
    }
    if (acting || !streaming.has(environmentId)) return;
    setActing(true);
    setFailure(null);
    const result = await manageOutbox({
      environmentId,
      input: { expectedAccountId, threadId: entry.threadId, updatedAt: entry.updatedAt, action },
    });
    setActing(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    if (action === "discard") restore(expectedAccountId, entry);
  }
  function canMarkDone(item: InboxItem) {
    if (cachedIds.has(item.environmentId))
      return !!item.threadId || !lastPages.get(item.environmentId)?.hasMore;
    if (
      firstPages
        .get(item.environmentId)
        ?.outbox?.some(
          (entry) => entry.threadId === item.threadId && entry.updatedAt === item.updatedAt,
        )
    )
      return false;
    if (item.threadId !== null) return true;
    // An authored result can precede its GitHub notification by several pages.
    const last = lastPages.get(item.environmentId);
    return (
      !!last &&
      !query.isPending &&
      !last.stale &&
      !missingNotifications.has(item.accountId) &&
      !(last.notificationsHaveMore ?? last.hasMore)
    );
  }
  async function done(item: InboxItem, github = false) {
    if (pending.has(item.id) || !canMarkDone(item)) return;
    setFailure(null);
    const local = cachedIds.has(item.environmentId);
    const track = !!item.threadId && !github && (local || versioned.has(item.environmentId));
    if (item.threadId !== null && local) {
      if (github) return;
      const now = queueTime();
      const row = {
        environmentId: item.environmentId,
        accountId: item.accountId,
        entry: {
          threadId: item.threadId,
          repository: item.repository,
          number: item.number,
          updatedAt: item.updatedAt,
          createdAt: now,
          attempts: 0,
          retryAt: now,
        },
      };
      setQueued((current) => [...current.filter((old) => queuedKey(old) !== queuedKey(row)), row]);
    } else if (item.threadId !== null && (github || track)) {
      setPending((ids) => new Set(ids).add(item.id));
      const result = await markDone({
        environmentId: item.environmentId,
        input: {
          threadId: item.threadId,
          expectedAccountId: item.accountId,
          ...(track && {
            updatedAt: item.updatedAt,
            repository: item.repository,
            number: item.number,
          }),
        },
      });
      setPending((ids) => {
        const next = new Set(ids);
        next.delete(item.id);
        return next;
      });
      if (result._tag === "Failure") {
        setFailure(formatEnvironmentQueryError(result.cause, m));
        return;
      }
    }
    updateHistory((current) =>
      updateInboxHistory(current, item, "done", track ? item.environmentId : undefined),
    );
    if (!local && item.type === "pullRequest" && item.baseOid && item.headOid) {
      const edits = await loadChanges()
        .then(({ readInboxEdits }) => readInboxEdits(item))
        .catch(() => null);
      if (edits) updateHistory((current) => rememberInboxEdits(current, item, edits));
    }
  }
  function later(item: InboxItem) {
    updateHistory((current) => updateInboxHistory(current, item, "later"));
  }
  const refreshable = targets.filter(({ environmentId }) => !limited.has(environmentId));
  const canRefresh = !offline && !query.isPending && refreshable.length > 0;
  function refresh() {
    if (!canRefresh) return false;
    setFailure(null);
    const retry = query.failed.filter(({ environmentId }) => !limited.has(environmentId));
    query.refresh(retry.length ? retry : refreshable);
    return true;
  }

  // Older servers only expose the one-shot list RPC. Live servers own their polling schedule.
  const legacy = [
    ...targets.filter(({ input }) => !input.watch),
    ...query.failed.filter(({ input }) => input.watch),
  ];
  function refreshDue() {
    if (query.isPending) return false;
    const now = queueTime();
    const due = legacy.filter(({ environmentId }) => (limited.get(environmentId) ?? 0) <= now);
    if (!due.length) return false;
    query.refresh(due);
    return true;
  }
  const refreshLegacy = useEffectEvent(refreshDue);
  useLiveRefresh(refreshDue, {
    enabled: active && !backgroundSync && legacy.length > 0,
    intervalMs: 120_000,
  });
  const legacyBackground = backgroundSync && legacy.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Compatibility with hosts predating the shared inbox stream.
  useEffect(() => {
    if (!legacyBackground) return;
    const timer = setInterval(refreshLegacy, 120_000);
    return () => clearInterval(timer);
  }, [legacyBackground]);

  const more = offline
    ? []
    : [...lastPages].filter(
        ([id, page]) =>
          !cachedIds.has(id) &&
          !failed.has(id) &&
          !limited.has(id) &&
          !page.stale &&
          page.hasMore &&
          (pages.get(id) ?? 1) < 1000,
      );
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
    (active || backgroundSync) &&
    more.length > 0 &&
    !query.isPending &&
    query.answers.length + query.failed.length === targets.length &&
    query.values.every(
      ([id, page]) => failed.has(id) || exhausted.has(id) || accounts.get(id) === page.accountId,
    )
      ? targets.length
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load one page at a time so badges and alerts include every group outside Settings.
  useEffect(() => {
    if (nextCountPage === null) return;
    const timer = setTimeout(advance, 2_000);
    return () => clearTimeout(timer);
  }, [nextCountPage]);
  const error = offline
    ? null
    : (failure ??
      rateLimitNotice ??
      query.error?.message ??
      (results.some(([, page]) => page.stale)
        ? gt`GitHub sync is delayed. Retrying automatically.`
        : missingNotifications.size > 0
          ? gt`GitHub notifications are unavailable. Refresh before marking your own items done.`
          : partial
            ? gt`Some GitHub data is unavailable. Refresh to retry.`
            : null) ??
      (allowed.size === 0 && active
        ? gt`Connect to an environment with GitHub inbox access.`
        : null));
  return {
    ...sections,
    tabs,
    setTabs,
    activeId,
    setActiveId,
    ensureProject,
    sync,
    acting: acting || !!sending,
    onDevice: (id: EnvironmentId, accountId: string, entry: InboxOutboxEntry) =>
      localKeys.has(actionKey(id, accountId, entry)),
    outboxAction,
    cachedIds,
    previewIds,
    accounts: [...new Set(accounts.values())],
    hasFailedSources: failed.size > 0 || partial,
    partial:
      partial ||
      results.some(([, result]) => result.truncated) ||
      [...lastPages].some(
        ([id, result]) => result.hasMore && (offline || (pages.get(id) ?? 1) >= 1000),
      ),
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
    canRefresh,
    rateLimited: rateLimitNotice !== null && failure === null,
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
