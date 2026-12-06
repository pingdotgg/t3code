import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { CheckIcon, CoinsIcon, LayoutGridIcon, XIcon } from "lucide-react";
import { use, useEffect, useLayoutEffect, useState } from "react";

import { RegistryContext } from "@effect/atom-react";

import { useClientSettings } from "../hooks/useSettings";
import { useThreadActions } from "../hooks/useThreadActions";
import { cn } from "../lib/utils";
import {
  deriveLatestContextWindowSnapshot,
  formatContextWindowTokens,
  latestProviderTurnTokenUsage,
} from "../lib/contextWindow";
import { useFormattingLocale } from "../i18n/I18nProvider";
import { makePausableAtomRegistry } from "../lib/pausableAtomRegistry";
import { observeResize } from "../lib/observeResize";
import {
  MAX_TILE_COLUMNS,
  MAX_TILE_ROWS,
  TILE_GAP_PX,
  computeTileGrid,
  orderTileWallThreads,
  resolveTileState,
  selectTileWallThreads,
  tileWallKey,
  type TileState,
} from "../lib/tileWall";
import {
  useAllEnvironmentShellsBootstrapped,
  useDelegatedUnderParent,
  useProject,
  useQuietThreadProjection,
  useQuietThreadVisibleTurnItems,
  useServerConfigs,
  useThreadShells,
} from "../state/entities";
import { usePrefetchEnvironmentThread } from "../state/threads";
import { useEnvironmentScope } from "../state/session";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  closeTileWall,
  setTileWallLayout,
  setTileWallOrder,
  useTileWallStore,
} from "../tileWallStore";
import { SnoozeMenuButton } from "./sidebar/SidebarThreadRow";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Toggle, ToggleGroup } from "./ui/toggle-group";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import ChatView from "./ChatView";
import { ComposerHandleContext } from "../composerHandleContext";
import {
  BackgroundThreadContext,
  HiddenThreadViewContext,
  TileThreadContext,
} from "./chat/backgroundThread";

/** How long a closed, warmed wall keeps its tiles (and their thread streams) before releasing them. */
const WARM_LINGER_MS = 5 * 60_000;

// Theme tokens, not palette colors, so Solarized and every custom theme supply their own hues.
const TILE_STATE_STYLES: Record<
  TileState,
  { readonly label: string; readonly frame: string; readonly header: string }
> = {
  waiting: {
    label: "Waiting on you",
    frame: "border-tile-waiting",
    header: "bg-tile-waiting text-background",
  },
  running: { label: "Running", frame: "border-info", header: "bg-info text-background" },
  done: { label: "Done", frame: "border-success", header: "bg-success text-background" },
  failed: {
    label: "Failed",
    frame: "border-destructive",
    header: "bg-destructive text-background",
  },
  idle: { label: "New", frame: "border-border", header: "bg-muted text-foreground" },
};

const TILE_HEADER_BUTTON_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-sm bg-background/25 px-1.5 py-0.5 text-2xs font-bold tracking-wide uppercase hover:bg-background/40";

function reportTileActionFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : "An error occurred.",
    }),
  );
}

/** Its own component so streaming usage updates re-render this badge, not the whole tile. */
function TileTokenCount({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const formattingLocale = useFormattingLocale();
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const items = useQuietThreadVisibleTurnItems(threadRef);
  const providerThread = projection?.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  const usage = deriveLatestContextWindowSnapshot(
    items,
    latestProviderTurnTokenUsage(projection?.providerTurns ?? [], projection, providerThread),
    providerThread,
    projection?.providerTurns ?? [],
  );
  if (usage === null) return null;
  const tokens = formatContextWindowTokens(usage.threadTotalTokens, formattingLocale);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums opacity-75"
            aria-label={`Thread token usage ${tokens} tokens`}
          />
        }
      >
        <CoinsIcon className="size-3" />
        {tokens}
      </TooltipTrigger>
      <TooltipPopup>Thread token usage: {tokens} tokens</TooltipPopup>
    </Tooltip>
  );
}

function TileWallTile({
  thread,
  position,
  closed,
}: {
  readonly thread: EnvironmentThreadShell;
  /** The wall is out of sight; a menu left open would stay painted over the page behind it. */
  readonly closed: boolean;
  /** Where the tile sits on the wall; the DOM keeps creation order so a move never remounts it. */
  readonly position: number;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tileWallKey(thread),
  });
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const project = useProject(scopeProjectRef(thread.environmentId, thread.projectId));
  const stateKey = resolveTileState(thread);
  const state = TILE_STATE_STYLES[stateKey];
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { settleThread, snoozeThread } = useThreadActions();
  const environmentKnown = useServerConfigs().has(thread.environmentId);
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const [snoozeMenuOpen, setSnoozeMenuOpen] = useState(false);
  if (closed && snoozeMenuOpen) setSnoozeMenuOpen(false);
  // Read when the thread changes, not per render, so the snooze gate follows the thread's state.
  const [snoozeClock, setSnoozeClock] = useState(() => ({
    thread,
    now: new Date().toISOString(),
  }));
  if (snoozeClock.thread !== thread) {
    // oxlint-disable-next-line react/purity -- Reseeds the clock only in the render-phase adjustment that runs when the thread changes.
    setSnoozeClock({ thread, now: new Date().toISOString() });
  }
  const showSnooze = canOperate && environmentKnown && canSnooze(thread, { now: snoozeClock.now });
  const settleTile = async () =>
    reportTileActionFailure("Failed to settle thread", await settleThread(threadRef));
  const snoozeTile = async (preset: { readonly snoozedUntil: string }) =>
    reportTileActionFailure(
      "Failed to snooze thread",
      await snoozeThread(threadRef, preset.snoozedUntil),
    );

  const openThread = () => {
    closeTileWall();
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
  // The tile has no diff panel or terminal drawer; the full thread does.
  const parentPanel = {
    hostRef: threadRef,
    openToolDiff: openThread,
    runShellCommand: () =>
      toastManager.add({
        type: "info",
        title: "Open the thread to run shell commands",
        description: "Click the tile title to leave the wall and open this thread.",
      }),
  };

  return (
    <section
      ref={setNodeRef}
      style={{
        order: position,
        transform: CSS.Translate.toString(transform),
        transition,
        zIndex: isDragging ? 10 : undefined,
      }}
      data-side-chat-pane
      data-tile-wall-tile
      data-tile-state={stateKey}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border-2 bg-background focus-within:ring-2 focus-within:ring-inset focus-within:ring-foreground/30",
        isDragging && "opacity-90 shadow-2xl",
        state.frame,
      )}
    >
      <header
        {...listeners}
        className={cn(
          "flex h-9 shrink-0 cursor-grab touch-none items-center gap-2 px-3 select-none",
          isDragging && "cursor-grabbing",
          state.header,
        )}
      >
        <button
          type="button"
          className="min-w-0 flex-1 truncate text-left text-sm font-semibold hover:underline"
          onClick={openThread}
        >
          {thread.title}
        </button>
        {project ? (
          <span className="max-w-[30%] shrink-0 truncate text-xs opacity-75">{project.title}</span>
        ) : null}
        <TileTokenCount threadRef={threadRef} />
        <span className="shrink-0 rounded-sm bg-background/25 px-1.5 py-0.5 text-2xs font-bold tracking-wide uppercase">
          {state.label}
        </span>
        {showSnooze ? (
          <SnoozeMenuButton
            open={snoozeMenuOpen}
            onOpenChange={setSnoozeMenuOpen}
            onSnooze={(preset) => void snoozeTile(preset)}
            timestampFormat={timestampFormat}
            environmentId={thread.environmentId}
            triggerClassName={cn(TILE_HEADER_BUTTON_CLASS, "py-1")}
          />
        ) : null}
        {canOperate && environmentKnown ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label="Settle thread"
                  className={TILE_HEADER_BUTTON_CLASS}
                  onClick={() => void settleTile()}
                />
              }
            >
              <CheckIcon className="size-3" />
              Settle
            </TooltipTrigger>
            <TooltipPopup>Settle thread</TooltipPopup>
          </Tooltip>
        ) : null}
      </header>
      <BackgroundThreadContext value>
        <TileThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={thread.environmentId}
              threadId={thread.id}
              routeKind="server"
              embedded={parentPanel}
            />
          </ComposerHandleContext>
        </TileThreadContext>
      </BackgroundThreadContext>
    </section>
  );
}

function PrefetchTileThread({ thread }: { readonly thread: EnvironmentThreadShell }) {
  usePrefetchEnvironmentThread(thread.environmentId, thread.id);
  return null;
}

/**
 * Once the wall has been used on this device, it warms up at idle: each tile's cached thread is
 * decoded and the tiles mount out of sight one per idle period, so opening it only reveals it.
 * It stays mounted and laid out while closed; its atoms stay current but re-render only on open.
 */
export function TileWallHost({ open }: { readonly open: boolean }) {
  const used = useTileWallStore((state) => state.used);
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const [idle, setIdle] = useState(false);
  const [warm, setWarm] = useState(false);
  const [dropped, setDropped] = useState(false);
  if (open && !warm) setWarm(true);
  if (open && dropped) setDropped(false);
  // Each warm tile holds a live thread stream, so a wall left closed gives them up; the cache
  // prefetch stays, and the next open mounts the tiles from memory.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the hidden tiles' thread streams after the wall has stayed closed
  useEffect(() => {
    if (open || !warm || dropped) return;
    const timer = window.setTimeout(() => {
      setDropped(true);
      setWarm(false);
    }, WARM_LINGER_MS);
    return () => window.clearTimeout(timer);
  }, [open, warm, dropped]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for the browser's first idle period after startup
  useEffect(() => {
    if (!used || !bootstrapped || idle) return;
    return onIdle(() => setIdle(true));
  }, [used, bootstrapped, idle]);
  const mounted = open || (idle && !dropped);
  const warming = idle && !warm && !dropped;
  const registry = use(RegistryContext);
  const [pausable] = useState(() => makePausableAtomRegistry(registry));
  // Resumed before paint, so the revealed wall shows whatever changed while it was closed.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses the wall's atom notifications while it is out of sight
  useLayoutEffect(() => pausable.setPaused(!open), [pausable, open]);
  return (
    <>
      {idle ? <TileWallPrefetch /> : null}
      <RegistryContext value={pausable.registry}>
        <HiddenThreadViewContext value={!open}>
          {mounted ? (
            <TileWall warming={warming} closed={!open} onWarm={() => setWarm(true)} />
          ) : null}
        </HiddenThreadViewContext>
      </RegistryContext>
    </>
  );
}

function onIdle(callback: () => void): () => void {
  if (typeof window.requestIdleCallback !== "function") {
    const timer = window.setTimeout(callback, 500);
    return () => window.clearTimeout(timer);
  }
  const handle = window.requestIdleCallback(callback, { timeout: 3000 });
  return () => window.cancelIdleCallback(handle);
}

function TileWallPrefetch() {
  const threads = useThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  return selectTileWallThreads({ threads, delegatedUnderParent }).map((thread) => (
    <PrefetchTileThread key={tileWallKey(thread)} thread={thread} />
  ));
}

function TileCountPicker(props: {
  readonly label: string;
  readonly max: number;
  readonly value: number | null;
  readonly onChange: (value: number | null) => void;
}) {
  return (
    <div className="flex items-center gap-3">
      <span className="w-14 shrink-0 text-xs text-muted-foreground">{props.label}</span>
      <ToggleGroup
        aria-label={props.label}
        value={[props.value === null ? "auto" : String(props.value)]}
        onValueChange={(next) => {
          const value = next[0];
          if (value) props.onChange(value === "auto" ? null : Number(value));
        }}
      >
        <Toggle value="auto">Auto</Toggle>
        {Array.from({ length: props.max }, (_, index) => (
          <Toggle key={index} value={String(index + 1)}>
            {index + 1}
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
}

/**
 * Every unsettled thread as a live chat tile filling the window; toggled by `view.tiles.toggle`.
 * Tiles stay mounted, so a half-typed message waits in its composer while you work in another.
 */
function TileWall({
  warming,
  closed,
  onWarm,
}: {
  /** Mounting out of sight, one more tile per idle period, before the wall first opens. */
  readonly warming: boolean;
  /** Out of sight; once warm its laid-out contents are skipped, so opening restyles nothing. */
  readonly closed: boolean;
  readonly onWarm: () => void;
}) {
  const threads = useThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const tiles = selectTileWallThreads({ threads, delegatedUnderParent });
  const [warmedTiles, setWarmedTiles] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts one hidden tile per browser idle period so warming never blocks input for long
  useEffect(() => {
    if (!warming) return;
    if (warmedTiles >= tiles.length) {
      onWarm();
      return;
    }
    return onIdle(() => setWarmedTiles((count) => count + 1));
  }, [warming, warmedTiles, tiles.length, onWarm]);
  const mountedTiles = warming ? tiles.slice(0, warmedTiles) : tiles;
  const savedOrder = useTileWallStore((state) => state.order);
  const orderedKeys = orderTileWallThreads(tiles, savedOrder).map(tileWallKey);
  // A small drag distance keeps a plain click on the title opening the thread.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const from = orderedKeys.indexOf(String(active.id));
    const to = orderedKeys.indexOf(String(over.id));
    if (from >= 0 && to >= 0) setTileWallOrder(arrayMove(orderedKeys, from, to));
  };
  const [layoutOpen, setLayoutOpen] = useState(false);
  if (closed && layoutOpen) setLayoutOpen(false);
  const columnsPreference = useTileWallStore((state) => state.columns);
  const rowsPreference = useTileWallStore((state) => state.rows);
  const [gridElement, setGridElement] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  // Measured before paint and tiles wait for it, so they never mount into a one-column grid and reflow.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the wall's measured size into state so the grid shape follows the window
  useLayoutEffect(() => {
    if (!gridElement) return;
    const read = () => {
      const width = gridElement.clientWidth;
      const height = gridElement.clientHeight;
      setSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    read();
    return observeResize(gridElement, read);
  }, [gridElement]);

  const { columns, visibleRows, minTileHeightPx } = computeTileGrid(
    tiles.length,
    size.width,
    size.height,
    { columns: columnsPreference, rows: rowsPreference },
  );
  return (
    <div
      data-tile-wall
      className={cn(
        "fixed inset-0 z-50 flex flex-col gap-1 bg-background p-1.5",
        closed && "invisible",
        closed && !warming && "[content-visibility:hidden]",
      )}
      role="region"
      aria-label="Thread tile wall"
      aria-hidden={closed || undefined}
      inert={closed}
    >
      <div className="flex h-7 shrink-0 items-center gap-2 px-1 text-xs text-muted-foreground">
        <span>{tiles.length === 1 ? "1 thread" : `${tiles.length} threads`}</span>
        <div className="ms-auto flex items-center gap-1">
          <Popover open={layoutOpen} onOpenChange={setLayoutOpen}>
            <PopoverTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="xs"
                  aria-label="Tile layout"
                  title="Tile layout"
                />
              }
            >
              <LayoutGridIcon />
              {columns} × {visibleRows}
            </PopoverTrigger>
            <PopoverPopup align="end" padding="compact">
              <div className="flex flex-col gap-2">
                <TileCountPicker
                  label="Columns"
                  max={MAX_TILE_COLUMNS}
                  value={columnsPreference}
                  onChange={(value) => setTileWallLayout({ columns: value })}
                />
                <TileCountPicker
                  label="Rows"
                  max={MAX_TILE_ROWS}
                  value={rowsPreference}
                  onChange={(value) => setTileWallLayout({ rows: value })}
                />
                <p className="text-xs text-muted-foreground">
                  The most tiles shown at once. The rest scroll. Auto fits the window.
                </p>
              </div>
            </PopoverPopup>
          </Popover>
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label="Close tile wall"
            title="Close tile wall"
            onClick={closeTileWall}
          >
            <XIcon />
          </Button>
        </div>
      </div>
      <div
        ref={setGridElement}
        className="grid min-h-0 min-w-0 flex-1 overflow-y-auto"
        style={{
          gap: TILE_GAP_PX,
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          // max(), not minmax(): a minmax track shrinks to fit every row on screen instead of scrolling.
          gridAutoRows: `max(${minTileHeightPx}px, calc((100% - ${(visibleRows - 1) * TILE_GAP_PX}px) / ${visibleRows}))`,
        }}
      >
        {size.width === 0 ? null : tiles.length === 0 ? (
          <p className="col-span-full self-center text-center text-sm text-muted-foreground">
            No active threads. Press the shortcut again to leave the tile wall.
          </p>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext items={orderedKeys} strategy={rectSortingStrategy}>
              {mountedTiles.map((thread) => (
                <TileWallTile
                  key={tileWallKey(thread)}
                  thread={thread}
                  closed={closed}
                  position={orderedKeys.indexOf(tileWallKey(thread))}
                />
              ))}
            </SortableContext>
          </DndContext>
        )}
      </div>
    </div>
  );
}
