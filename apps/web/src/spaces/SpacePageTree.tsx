import { useGT, T } from "gt-react";
import {
  lazy,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { Link, useParams } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { SpacePageGlyph } from "./SpacePageGlyph";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceId, SpacePageId } from "@t2code/contracts/spaces";
import { canBrowseSpaces } from "@t2code/client-runtime/state/spaces";
import { useEnvironment } from "../state/environments";
import { spacePageNavigation, useSpacesAvailability } from "../state/spaces";
import { Button } from "../components/ui/button";
import { SidebarMenuButton, useSidebar } from "../components/ui/sidebar";
import { SpacesUnavailable } from "./SpacesUnavailable";
import { spacePageTreeRows, type SpacePageTreeRow } from "./SpacePageTree.logic";
import { SpacePageFocusOwner } from "./SpacePageTree.focus";
import { SpaceListSkeleton } from "./SpaceSkeletons";
import { SpaceTreeRowMenu, type SpaceTreeRowAction } from "./SpaceTreeRowMenu";

const SpaceTreeRowActions = lazy(() => import("./SpaceTreeRowActions"));

export function SpacePageTree({
  environmentId,
  spaceId,
  header,
  footer,
}: {
  environmentId: EnvironmentId;
  spaceId: SpaceId;
  header?: ReactNode;
  footer?: ReactElement | undefined;
}) {
  const availability = useSpacesAvailability(environmentId);
  const environment = useEnvironment(environmentId);
  const capability = environment?.serverConfig?.environment.capabilities.spaces;
  if (
    !canBrowseSpaces(availability) ||
    !capability ||
    (capability.version !== 1 && capability.version !== 2)
  )
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        {header}
        <SpacesUnavailable availability={availability} />
        {footer}
      </div>
    );
  return (
    <PageTree
      key={JSON.stringify([
        environmentId,
        spaceId,
        capability.version,
        capability.limits.maxListRows,
      ])}
      environmentId={environmentId}
      spaceId={spaceId}
      version={capability.version}
      maxRows={capability.limits.maxListRows}
      header={header}
      footer={footer}
    />
  );
}

function PageTree({
  environmentId,
  spaceId,
  version,
  maxRows,
  header,
  footer,
}: {
  environmentId: EnvironmentId;
  spaceId: SpaceId;
  version: 1 | 2;
  maxRows: number;
  header?: ReactNode;
  footer?: ReactElement | undefined;
}) {
  const gt = useGT();

  const [navigation] = useState(() =>
    spacePageNavigation({ environmentId, spaceId, version, maxRows }),
  );
  const snapshot = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot);
  const { isMobile, setOpenMobile } = useSidebar();
  const { pageId: activePageId } = useParams({ strict: false });
  const rows = spacePageTreeRows(snapshot.windows);
  const listRef = useRef<LegendListRef | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [rowAction, setRowAction] = useState<SpaceTreeRowAction | null>(null);
  const [focusOwner] = useState(
    () => new SpacePageFocusOwner({ epoch: navigation.getSnapshot, pending: setPendingKey }),
  );
  const [attachList] = useState(() => (list: LegendListRef | null) => {
    listRef.current = list;
    focusOwner.attach(
      list
        ? {
            rows: () => list.getState().data,
            scrollToItem: (item) => list.scrollToItem({ item, animated: false }),
            cancelScroll: () => {
              // The pinned LegendList patch retires active targets before assigning a replacement resolver.
              void list.scrollToOffset({ offset: list.getState().scroll, animated: false });
            },
            containsFocus: () =>
              list.getScrollableNode()?.contains(document.activeElement) ?? false,
            focus: (key, last) => {
              const index = list
                .getState()
                .data.findIndex((row: SpacePageTreeRow) => row.key === key);
              if (index < 0) return;
              const element = list.getState().elementAtIndex(index);
              if (!(element instanceof HTMLElement)) return;
              const target = element.matches("[data-space-row]")
                ? element
                : element.querySelector<HTMLElement>("[data-space-row]");
              const actions = target?.querySelectorAll<HTMLElement>(
                "[data-space-action]:not(:disabled)",
              );
              const action = actions?.[last ? actions.length - 1 : 0];
              (action ?? target)?.focus({ preventScroll: true });
            },
          }
        : null,
    );
  });
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- synchronize focus scroll ownership with the virtualizer's committed data and cancel obsolete requests.
  useLayoutEffect(() => {
    void focusOwner.revalidate(snapshot, rows);
    return focusOwner.invalidate;
  }, [focusOwner, rows, snapshot]);
  const focusRow = (index: number, last = false) => {
    const row = rows[index];
    if (row) void focusOwner.request(row.key, last);
  };
  const focusList = () => {
    focusOwner.cancel();
    setFocusedKey(null);
    listRef.current?.getScrollableNode()?.focus({ preventScroll: true });
  };
  const first = (parentPageId: SpacePageId | null) => {
    focusList();
    navigation.first(parentPageId);
  };
  const next = (parentPageId: SpacePageId | null) => {
    focusList();
    navigation.next(parentPageId);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    // Menus portal out of the list, and their keys still bubble through the React tree.
    if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target)) return;
    const element = target.closest<HTMLElement>("[data-space-row]");
    const index = rows.findIndex((row) => row.key === element?.dataset.spaceRow);
    let next = index;
    if (event.key === "ArrowDown") next = Math.min(rows.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = index < 0 ? rows.length - 1 : Math.max(0, index - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = rows.length - 1;
    else if (event.key === "Tab") {
      if (index < 0) {
        if (event.shiftKey) return;
        next = 0;
      } else {
        const actions = element?.querySelectorAll<HTMLElement>(
          "[data-space-action]:not(:disabled)",
        );
        const boundary = actions?.[event.shiftKey ? 0 : actions.length - 1];
        if (boundary && target !== boundary) return;
        next = index + (event.shiftKey ? -1 : 1);
      }
    } else return;
    if (next < 0 || next >= rows.length) return;
    event.preventDefault();
    void focusRow(next, event.key === "Tab" && event.shiftKey);
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
      <LegendList<SpacePageTreeRow>
        ListHeaderComponent={
          <>
            {header}
            {snapshot.error ? (
              <p role="alert" className="px-2 text-sm">
                {snapshot.error}
              </p>
            ) : null}
          </>
        }
        ListFooterComponent={footer}
        ref={attachList}
        data={rows}
        keyExtractor={(row) => row.key}
        getItemType={(row) => row.kind}
        extraData={{ focusedKey, version, isMobile, setOpenMobile, activePageId }}
        estimatedItemSize={32}
        drawDistance={320}
        {...(focusedKey || pendingKey
          ? { alwaysRender: { keys: [focusedKey, pendingKey].filter((key) => key !== null) } }
          : {})}
        role="list"
        aria-label={gt`Pages. Use Up and Down to move between rows.`}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            focusOwner.cancel();
            setFocusedKey(null);
            setPendingKey(null);
          }
        }}
        renderItem={({ item: row, index }) => (
          <div
            role="listitem"
            aria-posinset={index + 1}
            aria-setsize={rows.length}
            aria-label={
              row.kind === "window"
                ? row.parentTitle
                  ? gt`Child pages of ${{ parentTitle: String(row.parentTitle) }}`
                  : gt`Page navigation`
                : undefined
            }
            data-space-row={row.key}
            tabIndex={-1}
            className="min-w-0 py-0.5"
            style={{ paddingInlineStart: `min(${row.depth * 12}px, 25%)` }}
            onFocusCapture={() => {
              focusOwner.cancel();
              setFocusedKey(row.key);
              setPendingKey(null);
            }}
          >
            {row.kind === "page" ? (
              <div className="group flex min-w-0 items-center gap-0.5">
                {version === 2 ? (
                  <span
                    className={
                      !row.expanded && row.page.hasChildren === false
                        ? "invisible"
                        : !row.expanded && row.page.hasChildren === undefined
                          ? "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                          : undefined
                    }
                  >
                    <Button
                      data-space-action
                      tabIndex={focusedKey === row.key ? 0 : -1}
                      variant="ghost"
                      size="icon-xs"
                      aria-label={gt`${{ value1: String(row.expanded ? "Hide" : "Show") }} child pages of ${{ value2: String(row.page.title || "Untitled page") }}`}
                      aria-expanded={row.expanded}
                      disabled={
                        (row.window.pending && !row.expanded) ||
                        (!row.expanded && row.page.hasChildren === false)
                      }
                      onClick={() => navigation.expand(row.window.parentPageId, row.page.id)}
                    >
                      <ChevronRightIcon className={row.expanded ? "rotate-90" : undefined} />
                    </Button>
                  </span>
                ) : (
                  <span aria-hidden className="w-2" />
                )}
                <SidebarMenuButton
                  data-space-action
                  isActive={row.page.id === activePageId}
                  tabIndex={focusedKey === row.key ? 0 : -1}
                  aria-label={
                    row.parentTitle
                      ? gt`${{ value1: String(row.page.title || "Untitled page") }}, child of ${{ parentTitle: String(row.parentTitle) }}`
                      : undefined
                  }
                  aria-current={row.page.id === activePageId ? "page" : undefined}
                  render={
                    <Link
                      to="/spaces/$environmentId/$spaceId/$pageId"
                      params={{ environmentId, spaceId: row.page.spaceId, pageId: row.page.id }}
                      search={{}}
                      onClick={() => {
                        if (isMobile) setOpenMobile(false);
                      }}
                    />
                  }
                >
                  <SpacePageGlyph icon={row.page.icon} />
                  <span>{row.page.title || gt`Untitled page`}</span>
                </SidebarMenuButton>
                <SpaceTreeRowMenu
                  environmentId={environmentId}
                  page={row.page}
                  parentPageId={row.window.parentPageId}
                  version={version}
                  tabIndex={focusedKey === row.key ? 0 : -1}
                  onNavigate={() => {
                    if (isMobile) setOpenMobile(false);
                  }}
                  onAction={(action) =>
                    setRowAction((previous) => ({ ...action, id: (previous?.id ?? 0) + 1 }))
                  }
                />
              </div>
            ) : (
              <PageWindowRow row={row} next={next} first={first} focused={focusedKey === row.key} />
            )}
          </div>
        )}
        className="min-h-0 flex-1 overflow-x-hidden overscroll-contain"
      />
      {rowAction ? (
        <Suspense fallback={null}>
          <SpaceTreeRowActions
            key={rowAction.id}
            environmentId={environmentId}
            action={rowAction}
            onClose={() => setRowAction(null)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function PageWindowRow({
  row,
  next,
  first,
  focused,
}: {
  row: Extract<SpacePageTreeRow, { kind: "window" }>;
  next: (parentPageId: SpacePageId | null) => void;
  first: (parentPageId: SpacePageId | null) => void;
  focused: boolean;
}) {
  const gt = useGT();

  const { window } = row;
  const label = row.parentTitle ? `Child pages of ${row.parentTitle}` : "Pages";
  return (
    <div className="min-w-0 space-y-1 px-2">
      {window.error ? (
        <div>
          <p role="alert" className="text-xs">
            {window.error}
          </p>
          <Button
            data-space-action
            tabIndex={focused ? 0 : -1}
            variant="ghost"
            size="xs"
            aria-label={gt`Retry from first pages: ${{ label: String(label) }}`}
            onClick={() => first(window.parentPageId)}
          >
            <T>Retry from first pages</T>
          </Button>
        </div>
      ) : !window.data ? (
        <SpaceListSkeleton label={gt`Loading pages`} />
      ) : window.data.items.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {window.cursor !== undefined || window.data.nextCursor !== null
            ? gt`No pages here.`
            : window.parentPageId === null
              ? gt`No pages in this space.`
              : gt`No child pages.`}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-1">
        {window.cursor ? (
          <Button
            data-space-action
            tabIndex={focused ? 0 : -1}
            variant="ghost"
            size="xs"
            aria-label={gt`First pages: ${{ label: String(label) }}`}
            disabled={window.pending}
            onClick={() => first(window.parentPageId)}
          >
            <T>First pages</T>
          </Button>
        ) : null}
        {window.data?.nextCursor && !window.error ? (
          <Button
            data-space-action
            tabIndex={focused ? 0 : -1}
            variant="ghost"
            size="xs"
            aria-label={gt`Next pages: ${{ label: String(label) }}`}
            disabled={window.pending}
            onClick={() => next(window.parentPageId)}
          >
            <T>Next pages</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
