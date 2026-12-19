import { IssueTrackerKind } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  AtSignIcon,
  CheckIcon,
  ClockIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileDiffIcon,
  MessageSquareIcon,
  InboxIcon,
  ListPlusIcon,
  Maximize2Icon,
  PanelRightIcon,
  RefreshCwIcon,
  SettingsIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  type ComponentProps,
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from "react";

import { Alert, AlertDescription } from "../ui/alert";
import { useOpenLink } from "~/browser/useOpenLink";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useEnvironments } from "~/state/environments";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
  TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR,
} from "../chat/composerFocusRedirect";
import { loadIssueDetailPanel, loadPullRequestDetailPanel } from "../chat/rightPanelSurfacePreload";
import { IssueGlyph } from "../issue/issuePresentation";
import {
  PULL_REQUEST_PAGE_ROW_CLASS,
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowLines,
} from "../pullRequest/PullRequestListRow";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Kbd } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import type { InboxItem } from "./inbox";
import { useInbox, type InboxTab } from "./useInbox";
import { InboxSyncStatus } from "./InboxSyncStatus";
import { InboxOfflinePreview, useInboxPriority } from "./InboxOffline";

const InboxChanges = lazy(async () => ({ default: (await import("./InboxChanges")).InboxChanges }));

const IssueDetailPanel = lazy(loadIssueDetailPanel);
const PullRequestDetailPanel = lazy(loadPullRequestDetailPanel);
const tracker = IssueTrackerKind.make("github");

function detailTarget(item: InboxItem) {
  const { projectId, host, repository, number } = item;
  if (item.type === "notification" || projectId === null) return { type: "summary" } as const;
  return item.type === "issue"
    ? ({
        type: item.type,
        reference: {
          projectId,
          tracker,
          host,
          scope: repository,
          key: String(number),
          expectedAccountId: item.accountId,
        },
      } as const)
    : ({
        type: item.type,
        reference: { projectId, host, repository, number, expectedAccountId: item.accountId },
      } as const);
}

const shortcutContext = () => ({
  terminalFocus: isTerminalFocused(),
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: !isElectron,
  isDesktop: isElectron,
});

function InboxButton({
  label,
  children,
  ...props
}: ComponentProps<typeof Button> & { label: string }) {
  return (
    <SharedTooltipTrigger
      label={label}
      render={<Button variant="ghost-muted" size="icon-sm" aria-label={label} {...props} />}
    >
      {children}
    </SharedTooltipTrigger>
  );
}

function InboxActions({
  item,
  pending,
  canMarkDone,
  loadNotifications,
  done,
  later,
}: {
  item: InboxItem;
  pending: boolean;
  canMarkDone: boolean;
  loadNotifications: (() => void) | null;
  done: (item: InboxItem) => void;
  later: (item: InboxItem) => void;
}) {
  const gt = useGT();
  const laterLabel = item.later ? gt`Undo later` : gt`Mark for later`;
  const doneLabel = gt`Mark as done in T3 Code`;
  return (
    <div className="flex items-center gap-1 pointer-coarse:gap-3">
      <InboxButton
        label={laterLabel}
        variant={item.later ? "secondary" : "ghost-muted"}
        disabled={pending}
        onClick={() => later(item)}
      >
        {item.later ? <Undo2Icon /> : <ClockIcon />}
      </InboxButton>
      {loadNotifications ? (
        <InboxButton
          label={gt`Load more notifications before marking this item done.`}
          onClick={loadNotifications}
        >
          <ListPlusIcon />
        </InboxButton>
      ) : (
        <InboxButton
          label={doneLabel}
          aria-keyshortcuts="Shift+D"
          disabled={pending || !canMarkDone}
          onClick={() => done(item)}
        >
          {pending ? <Spinner /> : <CheckIcon />}
        </InboxButton>
      )}
    </div>
  );
}

function InboxRow({
  item,
  active,
  environment,
  select,
  changes,
  actions,
}: {
  item: InboxItem;
  active: boolean;
  environment: string | undefined;
  select: (item: InboxItem) => void;
  changes: () => void;
  actions: React.ReactNode;
}) {
  const gt = useGT();
  const issue = item.type === "issue";
  const since = item.doneAt ? Date.parse(item.doneAt) : 0;
  const newComment = item.lastCommentAt && Date.parse(item.lastCommentAt) > since;
  const newCode =
    !issue &&
    item.lastCommitAt &&
    Date.parse(item.lastCommitAt) > since &&
    (!item.doneHead || item.headOid !== item.doneHead);
  const Icon =
    item.type === "notification"
      ? InboxIcon
      : issue
        ? IssueGlyph.issue
        : PullRequestGlyph.pullRequest;
  return (
    <li
      data-inbox-row={item.id}
      className={cn(
        "flex items-center gap-1 border-s-2 pe-2 [contain-intrinsic-block-size:58px] [content-visibility:auto]",
        active
          ? "border-s-primary bg-accent [overflow-anchor:none]"
          : "border-s-transparent hover:bg-accent/50",
      )}
    >
      <button
        type="button"
        data-inbox-select
        aria-current={active || undefined}
        className={cn(PULL_REQUEST_ROW_CLASS, PULL_REQUEST_PAGE_ROW_CLASS, "@container/inbox-row")}
        onClick={() => select(item)}
      >
        <Icon
          aria-label={
            item.type === "notification"
              ? (item.subjectType ?? gt`Other notifications`)
              : issue
                ? gt`Issue`
                : gt`Pull request`
          }
          className="size-4 shrink-0 text-muted-foreground"
        />
        <PullRequestRowLines
          title={item.title}
          number={
            <span className={PULL_REQUEST_ROW_NUMBER_CLASS}>
              {item.number ? `#${item.number}` : item.subjectType}
            </span>
          }
          signals={
            <>
              {newComment ? (
                <SharedTooltipTrigger label={gt`New comments`} render={<span />}>
                  <MessageSquareIcon
                    className="size-3.5 text-info-foreground"
                    aria-label={gt`New comments`}
                  />
                </SharedTooltipTrigger>
              ) : null}
              {item.newPings.includes("mention") ? (
                <SharedTooltipTrigger label={gt`Mention`} render={<span />}>
                  <AtSignIcon className="size-3.5 text-info-foreground" aria-label={gt`Mention`} />
                </SharedTooltipTrigger>
              ) : null}
              {item.newPings.includes("reviewRequest") ? (
                <SharedTooltipTrigger label={gt`Review request`} render={<span />}>
                  <EyeIcon
                    className="size-3.5 text-info-foreground"
                    aria-label={gt`Review request`}
                  />
                </SharedTooltipTrigger>
              ) : null}
            </>
          }
          meta={
            <>
              {item.later ? (
                <Badge variant="secondary" size="sm">
                  <T>Later</T>
                </Badge>
              ) : null}
              <span className="truncate">{item.repository}</span>
              {item.author ? (
                <span className="hidden truncate @[15rem]/inbox-row:block">@{item.author}</span>
              ) : null}
              {environment ? <span className="truncate">{environment}</span> : null}
            </>
          }
          updatedAt={item.updatedAt}
        />
      </button>
      {newCode ? (
        <InboxButton label={item.edits ? gt`Changes since Done` : gt`Code`} onClick={changes}>
          <FileDiffIcon className="text-info-foreground" />
        </InboxButton>
      ) : null}
      {actions}
    </li>
  );
}

export function InboxPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const openLink = useOpenLink(null);
  const { environments } = useEnvironments();
  const {
    groups,
    count,
    loading,
    error,
    rateLimited,
    canRefresh,
    refresh,
    done,
    later,
    pending,
    loadMore,
    canMarkDone,
    partial,
    offline,
    cachedIds,
    previewIds,
    tabs,
    setTabs,
    activeId,
    setActiveId,
    ensureProject,
  } = useInbox();
  const [cursor, setCursor] = useState<{ id: string; index: number } | null>(null);
  const [preview, setPreview] = useState(false);
  const [groupId, setGroupId] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const filled = groups.filter(({ items }) => items.length > 0);
  const shownGroup = filled.find(({ group }) => group.id === groupId);
  const shown = shownGroup ? [shownGroup] : filled;
  const groupTabs = [null, ...filled.map(({ group }) => group.id)];
  const tabsId = useId();
  const shownTab = groupTabs.indexOf(shownGroup?.group.id ?? null);
  if (!loading && !error && groupId !== null && !shownGroup) setGroupId(null);
  const showGroup = (next: number) => {
    setGroupId(groupTabs[next] ?? null);
    setCursor(null);
    setPreview(false);
    list.current?.scrollTo({ top: 0 });
    const tab = document.getElementById(`${tabsId}-tab-${next}`);
    if (tab?.parentElement?.contains(document.activeElement)) tab.focus();
  };
  const items = shown.flatMap(({ items }) => items);
  const index = items.findIndex((item) => item.id === cursor?.id);
  const current = index === -1 ? Math.min(cursor?.index ?? 0, items.length - 1) : index;
  const byId = new Map(filled.flatMap(({ items }) => items).map((item) => [item.id, item]));
  const openTabs = tabs.filter((tab) => byId.has(tab.id));
  if (!loading && !error && !loadMore && !partial && tabs.length !== openTabs.length) {
    setTabs(openTabs);
    if (!openTabs.some((tab) => tab.id === activeId)) setActiveId(null);
  }
  const active = openTabs.find((tab) => tab.id === activeId);
  const selected = active ? byId.get(active.id) : items[current];
  useInboxPriority(selected?.id);
  const target = (active || preview) && selected ? detailTarget(selected) : null;
  const labels = new Map(environments.map((env) => [env.environmentId, env.label]));
  const open = (item: InboxItem, view: InboxTab["view"] = "timeline") => {
    void ensureProject(item);
    const tab = { id: item.id, view };
    setTabs(
      tabs.some((other) => other.id === tab.id)
        ? tabs.map((other) => (other.id === tab.id ? tab : other))
        : [...tabs, tab],
    );
    setActiveId(item.id);
  };
  const close = (id: string) => {
    setTabs(tabs.filter((tab) => tab.id !== id));
    if (id === activeId) setActiveId(null);
  };
  const select = (item: InboxItem) => {
    setCursor({ id: item.id, index: items.indexOf(item) });
    void ensureProject(item);
    setPreview(true);
  };
  const showPreview = () => {
    if (!selected) return;
    if (!preview) void ensureProject(selected);
    setCursor({ id: selected.id, index: current });
    setPreview(!preview);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      !selected ||
      event.defaultPrevented ||
      event.isComposing ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      isCommandPaletteOpen()
    )
      return;
    const element = event.target;
    if (
      !(element instanceof HTMLElement) ||
      (element !== document.body && !element.closest('[data-workspace-area="inbox"]')) ||
      element.closest(TYPE_TO_FOCUS_EDITABLE_SELECTOR) ||
      document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)
    )
      return;
    const key = event.key.toLowerCase();
    const focused = active
      ? undefined
      : element.closest<HTMLElement>("[data-inbox-row]")?.dataset.inboxRow;
    if (!active && filled.length > 1 && !event.shiftKey && !event.repeat) {
      const at = groupTabs.indexOf(shownGroup?.group.id ?? null);
      const next =
        key === "]"
          ? (at + 1) % groupTabs.length
          : key === "["
            ? (at + groupTabs.length - 1) % groupTabs.length
            : /^[1-9]$/.test(key)
              ? Number(key) - 1
              : -1;
      if (next >= 0 && next < groupTabs.length) {
        showGroup(next);
        event.preventDefault();
        return;
      }
    }
    const row = focused ? items.find((item) => item.id === focused) : selected;
    if (!row) return;
    if (event.shiftKey) {
      if (
        key !== "d" ||
        event.repeat ||
        pending.has(row.id) ||
        !canMarkDone(row) ||
        (!focused && !cursor && !active)
      )
        return;
      done(row);
    } else if (active) {
      if (key === "escape") close(active.id);
      else if (key === "c" && row.type === "pullRequest" && !event.repeat) open(row, "code");
      else return;
    } else if (key === "j" || key === "k") {
      const from = focused ? items.indexOf(row) : cursor ? current : -1;
      const next = Math.min(items.length - 1, Math.max(0, from + (key === "j" ? 1 : -1)));
      const item = items[next];
      if (!item) return;
      setCursor({ id: item.id, index: next });
      const button = list.current?.querySelector<HTMLButtonElement>(
        `[data-inbox-row="${CSS.escape(item.id)}"] [data-inbox-select]`,
      );
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest" });
    } else if (key === "s" && !event.repeat) {
      if (row === selected) showPreview();
      else select(row);
    } else if (key === "escape" && target) {
      setPreview(false);
    } else if (
      key === "enter" &&
      !event.repeat &&
      (element.closest("[data-inbox-select]") || !element.closest("button,a[href],summary"))
    ) {
      open(row);
    } else if (key === "c" && row.type === "pullRequest" && !event.repeat) {
      open(row, "code");
    } else return;
    event.preventDefault();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Inbox keys also work before the list has focus.
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const actions = (item: InboxItem) => (
    <InboxActions
      item={item}
      canMarkDone={canMarkDone(item)}
      loadNotifications={
        item.threadId === null &&
        !cachedIds.has(item.environmentId) &&
        !loading &&
        !canMarkDone(item)
          ? loadMore
          : null
      }
      pending={pending.has(item.id)}
      done={done}
      later={later}
    />
  );
  return (
    <SidebarInset
      {...workspaceAreaProps("inbox", 1)}
      className="@container/inbox h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <WorkspaceBreadcrumb className="flex-1" ariaLabel={gt`Inbox`}>
          <WorkspaceBreadcrumbItem current className="gap-2">
            <h1 className="truncate">
              <T>Inbox</T>
            </h1>
            <Badge variant="secondary">
              {count}
              {(loadMore || partial) && groups.some(({ group }) => group.count) ? "+" : null}
            </Badge>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <div
          className="flex items-center gap-1 [-webkit-app-region:no-drag]"
          data-workspace-titlebar-controls
        >
          {offline ? (
            <Badge variant="secondary">
              <T>Offline</T>
            </Badge>
          ) : null}
          <InboxSyncStatus />
          <InboxButton
            label={
              loading
                ? gt`Syncing…`
                : offline
                  ? gt`Offline`
                  : rateLimited
                    ? gt`Rate limited`
                    : gt`Refresh`
            }
            aria-disabled={!canRefresh}
            onClick={() => {
              if (canRefresh) refresh();
            }}
          >
            <RefreshCwIcon />
          </InboxButton>
          <InboxButton
            label={gt`Inbox settings`}
            onClick={() => void navigate({ to: "/settings/inbox" })}
          >
            <SettingsIcon />
          </InboxButton>
          <InboxButton
            label={gt`Toggle preview`}
            aria-pressed={target !== null}
            aria-keyshortcuts="S"
            disabled={!!active || !selected}
            onClick={showPreview}
          >
            <PanelRightIcon />
          </InboxButton>
        </div>
      </WorkspacePageHeader>
      {openTabs.length ? (
        <div
          role="group"
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1"
          aria-label={gt`Inbox`}
        >
          <Button
            size="sm"
            variant={active ? "ghost-muted" : "secondary"}
            onClick={() => setActiveId(null)}
          >
            <InboxIcon />
            <T>Inbox</T>
          </Button>
          {openTabs.map(({ id }) => {
            const item = byId.get(id)!;
            return (
              <div
                key={id}
                className={cn(
                  "flex shrink-0 items-center rounded-md",
                  activeId === id && "bg-accent",
                )}
              >
                <Button
                  size="sm"
                  variant="ghost"
                  aria-current={activeId === id || undefined}
                  onClick={() => setActiveId(id)}
                >
                  <span className="max-w-48 truncate">
                    {item.repository} {item.number ? `#${item.number}` : item.subjectType}
                  </span>
                </Button>
                <InboxButton label={gt`Close`} onClick={() => close(id)}>
                  <XIcon />
                </InboxButton>
              </div>
            );
          })}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col",
            active ? "hidden" : target && "hidden @[52rem]/inbox:flex @[52rem]/inbox:flex-[2]",
          )}
        >
          {filled.length > 1 ? (
            <div
              role="tablist"
              aria-label={gt`Inbox groups`}
              className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1"
              onKeyDown={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                const last = groupTabs.length - 1;
                const next =
                  event.key === "ArrowRight"
                    ? shownTab === last
                      ? 0
                      : shownTab + 1
                    : event.key === "ArrowLeft"
                      ? shownTab === 0
                        ? last
                        : shownTab - 1
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? last
                          : -1;
                if (next < 0) return;
                event.preventDefault();
                showGroup(next);
              }}
            >
              {groupTabs.map((id, index) => {
                const section = filled.find(({ group }) => group.id === id);
                const selectedTab = index === shownTab;
                return (
                  <button
                    key={id ?? ""}
                    id={`${tabsId}-tab-${index}`}
                    type="button"
                    role="tab"
                    aria-selected={selectedTab}
                    aria-controls={`${tabsId}-panel`}
                    tabIndex={selectedTab ? 0 : -1}
                    className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-accent aria-selected:bg-accent aria-selected:text-foreground forced-colors:aria-selected:outline-2 forced-colors:aria-selected:outline-solid forced-colors:aria-selected:-outline-offset-2"
                    onClick={() => showGroup(index)}
                  >
                    <span className="max-w-48 truncate">
                      {section ? section.group.name : gt`All`}
                    </span>
                    <span className="tabular-nums opacity-70">
                      {(section ? [section] : filled).reduce(
                        (total, { items }) => total + items.length,
                        0,
                      )}
                      {loadMore || partial ? "+" : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
          <div
            ref={list}
            {...(filled.length > 1 && {
              id: `${tabsId}-panel`,
              role: "tabpanel",
              "aria-labelledby": `${tabsId}-tab-${shownTab}`,
            })}
            className="min-h-0 min-w-0 flex-1 overflow-y-auto"
          >
            <WorkspacePageContainer className="min-h-full gap-4">
              {rateLimited ? (
                <Alert variant="warning" size="compact" role="status">
                  <ClockIcon />
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : error ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm"
                >
                  <span className="break-words">{error}</span>
                  <Button variant="outline" size="sm" disabled={!canRefresh} onClick={refresh}>
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}
              {items.length === 0 && !error && !loadMore ? (
                <Empty size="compact">
                  {loading ? (
                    <Spinner />
                  ) : (
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <InboxIcon />
                      </EmptyMedia>
                      <EmptyTitle>
                        <T>You're all caught up</T>
                      </EmptyTitle>
                    </EmptyHeader>
                  )}
                </Empty>
              ) : null}
              {shown.map(({ group, items: entries }) => (
                <section key={group.id} className="overflow-hidden rounded-xl border bg-card">
                  {shownGroup ? null : (
                    <h2 className="flex items-center gap-2 border-b bg-muted/30 px-3 py-2 text-sm font-medium">
                      <span className="truncate">{group.name}</span>
                      <span className="text-xs font-normal text-muted-foreground tabular-nums">
                        {entries.length}
                        {loadMore || partial ? "+" : null}
                      </span>
                    </h2>
                  )}
                  <ul className="divide-y">
                    {entries.map((item) => (
                      <InboxRow
                        key={item.id}
                        item={item}
                        active={item === selected && cursor !== null}
                        environment={labels.size > 1 ? labels.get(item.environmentId) : undefined}
                        select={select}
                        changes={() =>
                          open(
                            item,
                            item.edits && item.baseOid && item.headOid ? "changes" : "code",
                          )
                        }
                        actions={actions(item)}
                      />
                    ))}
                  </ul>
                </section>
              ))}
              {loadMore ? (
                <div className="flex h-8 items-center justify-center self-center sm:h-7">
                  {loading ? (
                    <Spinner size="md" aria-label={gt`Loading more`} />
                  ) : (
                    <Button variant="outline" size="sm" onClick={loadMore}>
                      <T>Load more</T>
                    </Button>
                  )}
                </div>
              ) : null}
            </WorkspacePageContainer>
          </div>
        </div>
        {target && selected ? (
          <aside className="flex min-h-0 min-w-0 flex-[3] flex-col overflow-hidden @[52rem]/inbox:border-s">
            <div className="flex items-center gap-2 border-b px-2 py-1.5">
              <InboxButton
                label={active ? gt`Close` : gt`Close preview`}
                onClick={() => (active ? close(active.id) : setPreview(false))}
              >
                <XIcon />
              </InboxButton>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {selected.repository}{" "}
                {selected.number ? `#${selected.number}` : selected.subjectType}
              </span>
              {active?.view === "changes" ? (
                <Button size="sm" variant="outline" onClick={() => open(selected, "code")}>
                  <T>Code</T>
                </Button>
              ) : null}
              {selected.threadId && !previewIds.has(selected.environmentId) ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending.has(selected.id) || !canMarkDone(selected)}
                  onClick={() => void done(selected, true)}
                >
                  <T>Mark as done on GitHub</T>
                </Button>
              ) : null}
              {actions(selected)}
              {active ? (
                <InboxButton
                  label={gt`Open on GitHub`}
                  onClick={() => void openLink(selected.url).catch(console.error)}
                >
                  <ExternalLinkIcon />
                </InboxButton>
              ) : (
                <InboxButton label={gt`Open`} onClick={() => open(selected)}>
                  <Maximize2Icon />
                </InboxButton>
              )}
            </div>
            <div className="min-h-0 flex-1">
              <Suspense fallback={<Spinner />}>
                {previewIds.has(selected.environmentId) ? (
                  <InboxOfflinePreview item={selected} />
                ) : active?.view === "changes" && selected.edits ? (
                  <InboxChanges
                    key={JSON.stringify([
                      selected.id,
                      selected.environmentId,
                      selected.projectId,
                      selected.updatedAt,
                      selected.baseOid,
                      selected.headOid,
                    ])}
                    item={selected}
                  />
                ) : target.type === "summary" ? (
                  <article className="flex flex-col items-start gap-3 p-4">
                    <h2 className="text-sm font-medium">{selected.title}</h2>
                    <span className="text-xs text-muted-foreground">
                      {selected.repository} · {selected.subjectType ?? selected.type}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void openLink(selected.url).catch(console.error)}
                    >
                      <ExternalLinkIcon />
                      <T>Open on GitHub</T>
                    </Button>
                  </article>
                ) : target.type === "issue" ? (
                  <IssueDetailPanel
                    key={selected.id}
                    environmentId={selected.environmentId}
                    reference={target.reference}
                  />
                ) : (
                  <PullRequestDetailPanel
                    key={selected.id + (active?.view ?? "preview")}
                    environmentId={selected.environmentId}
                    reference={target.reference}
                    shortcutsEnabled={false}
                    getShortcutContext={shortcutContext}
                    initialTab={active?.view === "code" ? "code" : "timeline"}
                  />
                )}
              </Suspense>
            </div>
          </aside>
        ) : null}
      </div>
      {items.length > 0 && !active ? (
        <footer className="hidden items-center justify-center gap-4 border-t px-3 py-2 text-xs text-muted-foreground @[40rem]/inbox:flex pointer-coarse:hidden">
          <span className="flex items-center gap-1">
            <Kbd>J</Kbd>
            <Kbd>K</Kbd>
            <T>Move</T>
          </span>
          <span className="flex items-center gap-1">
            <Kbd>Enter</Kbd>
            <T>Open</T>
          </span>
          {selected?.projectId != null ? (
            <span className="flex items-center gap-1">
              <Kbd>S</Kbd>
              <T>Preview</T>
            </span>
          ) : null}
          {selected?.type === "pullRequest" ? (
            <span className="flex items-center gap-1">
              <Kbd>C</Kbd>
              <T>Code</T>
            </span>
          ) : null}
          {filled.length > 1 ? (
            <span className="flex items-center gap-1">
              <Kbd>[</Kbd>
              <Kbd>]</Kbd>
              <T>Group</T>
            </span>
          ) : null}
          <span className="flex items-center gap-1">
            <Kbd>Shift</Kbd>
            <Kbd>D</Kbd>
            <T>Done</T>
          </span>
        </footer>
      ) : null}
    </SidebarInset>
  );
}
