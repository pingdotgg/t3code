import {
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  FolderIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  scopedProjectKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";

import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { useEnvironmentScope } from "../../state/session";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { formatChatTimestampTooltip } from "../../timestampFormat";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { RelativeTime } from "../RelativeTime";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectLabel } from "../ProjectLabel";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

const ARCHIVED_PAGE_SIZE = 50;

type ArchivedAction = "unarchive" | "delete";

interface ArchivedThreadRowData {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly sortAtMs: number;
  readonly project: EnvironmentProject | null;
  readonly target: ScopedThreadRef;
}

export interface SidebarArchivedViewInput {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly projectKeys: ReadonlySet<string> | null;
  readonly scopedProjectNames: string;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly onClearProjectScope: () => void;
  readonly onExit: () => void;
  readonly onOpenThread: (target: ScopedThreadRef) => void;
  readonly routeThreadKey: string | null;
}

/**
 * The sidebar's archived view: a header for the sticky slot and the filtered, paginated list.
 * Callers pass no environment ids while the view is closed, so no archived snapshots are requested.
 */
export function useSidebarArchivedThreads(input: SidebarArchivedViewInput): {
  readonly header: ReactNode;
  readonly content: ReactNode;
} {
  const { snapshots, error, isLoading, refresh } = useArchivedThreadSnapshots(input.environmentIds);

  const projectsByKey = new Map<string, EnvironmentProject>();
  for (const { environmentId, snapshot } of snapshots) {
    for (const project of snapshot.projects) {
      projectsByKey.set(`${environmentId}:${project.id}`, { ...project, environmentId });
    }
  }

  const normalizedQuery = input.query.trim().toLocaleLowerCase();
  const rows: ArchivedThreadRowData[] = snapshots
    .flatMap(({ environmentId, snapshot }) =>
      snapshot.threads.map((thread) => ({
        environmentId,
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        archivedAt: thread.archivedAt === null ? null : DateTime.formatIso(thread.archivedAt),
        createdAt: DateTime.formatIso(thread.createdAt),
        sortAtMs: DateTime.toEpochMillis(thread.archivedAt ?? thread.createdAt),
        project: projectsByKey.get(`${environmentId}:${thread.projectId}`) ?? null,
        target: scopeThreadRef(environmentId, thread.id),
      })),
    )
    .filter(
      (row) =>
        (input.projectKeys === null ||
          input.projectKeys.has(
            scopedProjectKey({
              environmentId: row.environmentId,
              projectId: row.projectId,
            }),
          )) &&
        (normalizedQuery.length === 0 ||
          row.title.toLocaleLowerCase().includes(normalizedQuery) ||
          (row.project?.title.toLocaleLowerCase().includes(normalizedQuery) ?? false)),
    )
    .sort((left, right) => right.sortAtMs - left.sortAtMs || left.id.localeCompare(right.id));

  const hasMultipleEnvironments = new Set(rows.map((row) => row.environmentId)).size > 1;
  const count = error === null && !isLoading ? rows.length : undefined;

  return {
    header: (
      <SidebarArchivedHeader
        count={count}
        query={input.query}
        onQueryChange={input.onQueryChange}
        onExit={input.onExit}
        projectScopeLabel={input.scopedProjectNames.length > 0 ? input.scopedProjectNames : null}
        onClearProjectScope={input.onClearProjectScope}
      />
    ),
    content: (
      <SidebarArchivedThreads
        rows={rows}
        environmentLabelById={input.environmentLabelById}
        environmentIds={input.environmentIds}
        projectKeys={input.projectKeys}
        query={input.query}
        hasMultipleEnvironments={hasMultipleEnvironments}
        routeThreadKey={input.routeThreadKey}
        isLoading={isLoading}
        error={error}
        onRetry={refresh}
        onExit={input.onExit}
        onOpenThread={input.onOpenThread}
        onClearFilters={() => {
          input.onQueryChange("");
          input.onClearProjectScope();
        }}
      />
    ),
  };
}

function SidebarArchivedHeader({
  count,
  query,
  onQueryChange,
  onExit,
  projectScopeLabel,
  onClearProjectScope,
}: {
  readonly count: number | undefined;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly onExit: () => void;
  readonly projectScopeLabel: string | null;
  readonly onClearProjectScope: () => void;
}) {
  const t = useUiTranslation();
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const returnSearchFocus = useRef(false);
  const expanded = searchOpen || query.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the search input after the user expands it
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  return (
    <div
      className="flex flex-col gap-1"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !expanded) {
          event.preventDefault();
          onExit();
        }
      }}
    >
      <div className="flex min-w-0 items-center gap-1">
        <SharedTooltipTrigger
          label={t("Back to threads")}
          side="bottom"
          render={
            <SidebarMenuButton
              size="icon"
              type="button"
              aria-label={t("Back to threads")}
              className="relative size-7 shrink-0"
              onClick={onExit}
            />
          }
        >
          <ArrowLeftIcon />
        </SharedTooltipTrigger>
        {!expanded ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
            <span className="min-w-0 truncate text-sm font-medium text-sidebar-foreground">
              {t("Archived")}
            </span>
            {count === undefined ? null : (
              <span className="shrink-0 text-xs font-normal tabular-nums text-sidebar-muted-foreground">
                {count}
              </span>
            )}
          </div>
        ) : (
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
            <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
            <SidebarInput
              ref={searchInputRef}
              nativeInput
              type="search"
              value={query}
              onChange={(event) => onQueryChange(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                if (query.length > 0) {
                  onQueryChange("");
                } else {
                  returnSearchFocus.current = true;
                  setSearchOpen(false);
                }
              }}
              placeholder={t("Search archived threads")}
              aria-label={t("Search archived threads")}
              className="min-w-0 flex-1"
            />
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              className="shrink-0"
              aria-label={
                query.length > 0 ? t("Clear archived search") : t("Close archived search")
              }
              onClick={() => {
                if (query.length > 0) {
                  onQueryChange("");
                  searchInputRef.current?.focus();
                } else {
                  returnSearchFocus.current = true;
                  setSearchOpen(false);
                }
              }}
            >
              <XIcon className="size-3" />
            </Button>
          </div>
        )}
        {!expanded ? (
          <SharedTooltipTrigger
            label={t("Search archived threads")}
            side="bottom"
            render={
              <SidebarMenuButton
                size="icon"
                type="button"
                aria-label={t("Search archived threads")}
                className="relative size-7 shrink-0"
                ref={(node) => {
                  if (node && returnSearchFocus.current) {
                    node.focus();
                    returnSearchFocus.current = false;
                  }
                }}
                onClick={() => setSearchOpen(true)}
              />
            }
          >
            <SearchIcon />
          </SharedTooltipTrigger>
        ) : null}
      </div>
      {projectScopeLabel !== null ? (
        <div className="flex min-w-0 items-center gap-1.5 px-1.5 text-2xs text-sidebar-muted-foreground">
          <FolderIcon className="size-3 shrink-0 text-(--sidebar-icon-color)" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            {t("Searching in {projects}", { projects: projectScopeLabel })}
          </span>
          <SharedTooltipTrigger
            label={t("Show all projects")}
            render={
              <Button
                type="button"
                size="icon-micro"
                variant="ghost-muted"
                className="shrink-0"
                aria-label={t("Show all projects")}
                onClick={onClearProjectScope}
              />
            }
            side="bottom"
          >
            <XIcon className="size-3" />
          </SharedTooltipTrigger>
        </div>
      ) : null}
    </div>
  );
}

function SidebarArchivedThreads({
  rows,
  environmentLabelById,
  environmentIds,
  projectKeys,
  query,
  hasMultipleEnvironments,
  routeThreadKey,
  isLoading,
  error,
  onRetry,
  onExit,
  onOpenThread,
  onClearFilters,
}: {
  readonly rows: ReadonlyArray<ArchivedThreadRowData>;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projectKeys: ReadonlySet<string> | null;
  readonly query: string;
  readonly hasMultipleEnvironments: boolean;
  readonly routeThreadKey: string | null;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onExit: () => void;
  readonly onOpenThread: (target: ScopedThreadRef) => void;
  readonly onClearFilters: () => void;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const { unarchiveThread, confirmAndDeleteThread } = useThreadActions();
  const pendingRef = useRef(new Set<string>());
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());

  const resetKey = `${query}\u0000${[...environmentIds].sort().join("\u001f")}\u0000${
    projectKeys === null ? "" : [...projectKeys].sort().join("\u001f")
  }`;
  const [paging, setPaging] = useState({ key: resetKey, limit: ARCHIVED_PAGE_SIZE });
  const limit = paging.key === resetKey ? paging.limit : ARCHIVED_PAGE_SIZE;
  const visibleRows = rows.slice(0, limit);
  const filtering = query.trim().length > 0 || projectKeys !== null;

  const runAction = async (action: ArchivedAction, row: ArchivedThreadRowData) => {
    const key = scopedThreadKey(row.target);
    const pending = pendingRef.current;
    if (pending.has(key)) return;
    pending.add(key);
    setPendingKeys(new Set(pending));
    const settled = await settlePromise(async () => {
      return action === "unarchive"
        ? await unarchiveThread(row.target)
        : await confirmAndDeleteThread(row.target, row.title);
    });
    pending.delete(key);
    setPendingKeys(new Set(pending));
    const result = settled._tag === "Failure" ? settled : settled.value;
    if (result._tag === "Success") {
      onRetry();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: t(action === "unarchive" ? "Failed to unarchive thread" : "Failed to delete thread"),
      description:
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : t("An error occurred."),
    });
  };

  const openContextMenu = async (
    row: ArchivedThreadRowData,
    position: { x: number; y: number },
    source: ReturnType<typeof contextMenuSourceOf>,
    canOperate: boolean,
  ) => {
    if (pendingRef.current.has(scopedThreadKey(row.target))) return;
    const items: ContextMenuItem<ArchivedAction | "open">[] = [
      { id: "open", label: t("Open") },
      ...(canOperate
        ? [
            { id: "unarchive" as const, label: t("Unarchive") },
            { id: "delete" as const, label: t("Delete"), destructive: true },
          ]
        : []),
    ];
    const result = await settlePromise(async () => {
      const clicked = await readLocalApi()?.contextMenu.show(items, position, source);
      if (clicked === "open") onOpenThread(row.target);
      else if (clicked === "unarchive" || clicked === "delete") await runAction(clicked, row);
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: t("Archived thread action failed"),
        description:
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : t("An error occurred."),
      });
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      onExit();
    }
  };

  if (error !== null) {
    return (
      <div className="flex flex-col items-start gap-1 px-2 py-3" onKeyDown={handleKeyDown}>
        <p role="alert" className="text-xs text-sidebar-muted-foreground">
          {t("Could not load archived threads")}
        </p>
        <Button variant="ghost" size="sm" onClick={onRetry}>
          {t("Retry")}
        </Button>
      </div>
    );
  }

  if (isLoading && rows.length === 0) {
    return (
      <div onKeyDown={handleKeyDown}>
        <p
          role="status"
          className="flex items-center gap-2 px-2 py-3 text-xs text-sidebar-muted-foreground"
        >
          <Spinner size="sm" tone="muted" />
          {t("Loading archived threads")}
        </p>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div
        className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60"
        onKeyDown={handleKeyDown}
      >
        <span>
          {filtering ? t("No archived threads match your filters") : t("No archived threads")}
        </span>
        {filtering ? (
          <button
            type="button"
            onClick={onClearFilters}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            {t("Show all archived threads")}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col" onKeyDown={handleKeyDown}>
      <ul aria-label={t("Archived")} className="flex flex-col gap-px">
        {visibleRows.map((row) => (
          <ArchivedThreadRow
            key={scopedThreadKey(row.target)}
            row={row}
            environmentLabel={environmentLabelById.get(row.environmentId) ?? row.environmentId}
            showEnvironment={hasMultipleEnvironments}
            isActive={routeThreadKey === scopedThreadKey(row.target)}
            pending={pendingKeys.has(scopedThreadKey(row.target))}
            onOpen={onOpenThread}
            onAction={(action) => void runAction(action, row)}
            onContextMenu={(position, source, canOperate) =>
              void openContextMenu(row, position, source, canOperate)
            }
          />
        ))}
      </ul>
      {rows.length > limit ? (
        <Button
          variant="ghost"
          size="sm"
          className="mx-2 my-1"
          onClick={() => setPaging({ key: resetKey, limit: limit + ARCHIVED_PAGE_SIZE })}
        >
          {t("Load more")}
        </Button>
      ) : null}
    </div>
  );
}

function ArchivedThreadRow({
  row,
  environmentLabel,
  showEnvironment,
  isActive,
  pending,
  onOpen,
  onAction,
  onContextMenu,
}: {
  readonly row: ArchivedThreadRowData;
  readonly environmentLabel: string;
  readonly showEnvironment: boolean;
  readonly isActive: boolean;
  readonly pending: boolean;
  readonly onOpen: (target: ScopedThreadRef) => void;
  readonly onAction: (action: ArchivedAction) => void;
  readonly onContextMenu: (
    position: { x: number; y: number },
    source: ReturnType<typeof contextMenuSourceOf>,
    canOperate: boolean,
  ) => void;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canOperate = useEnvironmentScope(row.environmentId, AuthOrchestrationOperateScope);
  const archivedTooltip = formatChatTimestampTooltip(
    row.archivedAt ?? row.createdAt,
    timestampFormat,
    m,
  );
  const timestampTooltip =
    row.archivedAt !== null && archivedTooltip.length > 0
      ? `${t("Archived")}: ${archivedTooltip}`
      : archivedTooltip;

  return (
    <li className="group/sidebar-row relative list-none">
      <button
        type="button"
        aria-current={isActive ? "page" : undefined}
        aria-label={row.title}
        onClick={() => onOpen(row.target)}
        onContextMenu={(event) => {
          event.preventDefault();
          onContextMenu(
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
            canOperate,
          );
        }}
        className={cn(
          "flex min-h-11 w-full cursor-pointer flex-col justify-center gap-0.5 rounded-md px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          canOperate &&
            "group-hover/sidebar-row:pe-16 group-focus-within/sidebar-row:pe-16 pointer-coarse:pe-16",
          isActive
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          <span
            className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
            data-privacy="title"
          >
            {row.title}
          </span>
          <SharedTooltipTrigger
            label={timestampTooltip}
            side="bottom"
            render={
              <span
                className={cn(
                  "shrink-0 text-xs text-muted-foreground/55 tabular-nums transition-opacity",
                  canOperate &&
                    "group-hover/sidebar-row:opacity-0 group-focus-within/sidebar-row:opacity-0 pointer-coarse:hidden",
                )}
              />
            }
          >
            <RelativeTime timestamp={row.archivedAt ?? row.createdAt} />
          </SharedTooltipTrigger>
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          {row.project !== null ? (
            <ProjectFavicon project={row.project} className="size-3.5 shrink-0" />
          ) : null}
          <span className="min-w-0 truncate">
            {row.project !== null ? (
              <ProjectLabel name={row.project.title} project={row.project} />
            ) : (
              t("No project")
            )}
          </span>
          {showEnvironment ? (
            <span className="shrink-0 truncate text-muted-foreground/55">· {environmentLabel}</span>
          ) : null}
        </span>
      </button>
      {canOperate ? (
        <span className="absolute inset-y-0 right-2 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/sidebar-row:opacity-100 pointer-coarse:opacity-100">
          <SharedTooltipTrigger
            label={t("Unarchive")}
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={t("Unarchive {title}", { title: row.title })}
                disabled={pending}
                onClick={(event) => {
                  event.stopPropagation();
                  onAction("unarchive");
                }}
              />
            }
          >
            <ArchiveRestoreIcon />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            label={t("Delete")}
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-destructive"
                aria-label={t("Delete {title}", { title: row.title })}
                disabled={pending}
                onClick={(event) => {
                  event.stopPropagation();
                  onAction("delete");
                }}
              />
            }
          >
            <Trash2Icon />
          </SharedTooltipTrigger>
        </span>
      ) : null}
    </li>
  );
}
