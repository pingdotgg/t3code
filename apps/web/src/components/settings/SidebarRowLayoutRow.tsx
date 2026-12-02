import {
  DndContext,
  type DragMoveEvent,
  type DragStartEvent,
  useDraggable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { T, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  ClockIcon,
  CpuIcon,
  EyeOffIcon,
  FolderIcon,
  GitBranchIcon,
  LaptopIcon,
  MoveHorizontalIcon,
  ShuffleIcon,
  SquareDashedIcon,
  TerminalIcon,
  Trash2Icon,
  TypeIcon,
} from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useAtomValue } from "@effect/atom-react";
import { ProviderInstanceId } from "@t3tools/contracts";

import * as Schema from "effect/Schema";

import { getLocalStorageItem } from "../../hooks/useLocalStorage";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import {
  resolveInitialThreadSidebarWidth,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "../threadSidebarWidth";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { projectGroupsSpanEnvironments } from "../../sidebarProjectGrouping";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { SidebarPointerSensor } from "../Sidebar.pointer";
import { SidebarThreadRow } from "../sidebar/SidebarThreadRow";
import { type PreviewThread, previewThreads, stageThread } from "./sidebarRowPreviewThreads";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_ITEMS,
  type SidebarRowItemForm,
  type SidebarRowItemId,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
  type SidebarRowVisibleLine,
  findSidebarRowToken,
  insertSidebarRowSpacer,
  isDefaultSidebarRowLayout,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  sidebarRowItemForms,
  storedSidebarRowLayout,
} from "../sidebar/sidebarRowLayout";
import { Button, ContentButton } from "../ui/button";
import { Label } from "../ui/label";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { Text } from "../ui/text";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { PopoverAction, PopoverSection } from "./LayoutEditor";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function saveLayout(layout: SidebarRowLayout) {
  updateClientSettings({ sidebarRowLayout: storedSidebarRowLayout(layout) });
}

function useItemLabel() {
  const m = useMessages();
  return (id: SidebarRowItemId) =>
    m(SIDEBAR_ROW_ITEMS.find((item) => item.id === id)?.label ?? SIDEBAR_ROW_ITEMS[0].label);
}

export function SidebarRowLayoutRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const isDefault = isDefaultSidebarRowLayout(
    resolveSidebarRowLayout(useClientSettings((settings) => settings.sidebarRowLayout)),
  );
  const reset = () => saveLayout(DEFAULT_SIDEBAR_ROW_LAYOUT);
  const doneRef = useRef<HTMLButtonElement>(null);
  const sensorRef = useRef<SidebarPointerSensor | null>(null);
  return (
    <SettingsRow
      {...searchableSetting("sidebar-row-layout")}
      description={gt("Choose what sidebar thread cards show, and where.")}
      resetAction={
        isDefault ? null : (
          <SettingResetButton
            ariaLabel={gt("Reset sidebar thread rows to default")}
            onClick={reset}
          />
        )
      }
      control={
        <Dialog
          onOpenChange={(open) => {
            // The editor stays mounted during the exit transition.
            if (!open) sensorRef.current?.cancel();
          }}
        >
          <DialogTrigger
            render={
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="w-full @min-[26rem]/settings-row:w-40"
              />
            }
          >
            <T>Customize</T>
          </DialogTrigger>
          <DialogPopup className="max-w-[min(48rem,calc(100vw-2rem))] sm:w-fit">
            <DialogHeader>
              <DialogTitle>
                <T>Sidebar thread rows</T>
              </DialogTitle>
              <DialogDescription>
                <T>Drag items to move them. Click one for options.</T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <SidebarRowLayoutEditor sensorRef={sensorRef} />
            </DialogPanel>
            <DialogFooter variant="bare">
              <Button
                type="button"
                variant="ghost"
                disabled={isDefault}
                onClick={() => {
                  reset();
                  // Reset disables itself, which would drop focus out of the dialog.
                  doneRef.current?.focus();
                }}
              >
                <T>Reset</T>
              </Button>
              <DialogClose render={<Button ref={doneRef} type="button" />}>
                <T>Done</T>
              </DialogClose>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      }
    />
  );
}

const LINES = ["top", "middle", "bottom", "hidden"] as const;
const CARD_LINES = ["top", "middle", "bottom"] as const;
/** Dragged out of the shelf, it adds a spacer where it lands. */
const NEW_SPACER = "new-spacer";
/** Keys of the stand-in spacers that hold an empty line open while dragging. */
const HOLD_PREFIX = "hold-";
/** In card pixels; the card is drawn at 1.25x, so every handle is at least 25px on screen. */
const MIN_GRAB = 20;

type DropTarget = { line: SidebarRowLine; index: number };
type Drag = { key: string; target: DropTarget | null };
type Box = { left: number; top: number; width: number; height: number };

interface DragGeometry {
  /** The card's corner in viewport pixels. */
  viewport: { left: number; top: number };
  /** Viewport pixels per card pixel: the card is drawn larger, and the dialog may be scaling in. */
  scale: number;
  card: Box;
  lines: Record<SidebarRowVisibleLine, Box>;
  items: ReadonlyArray<{ key: string; line: SidebarRowVisibleLine; box: Box }>;
}

function SidebarRowLayoutEditor({
  sensorRef,
}: {
  sensorRef: RefObject<SidebarPointerSensor | null>;
}) {
  const gt = useGT();
  const label = useItemLabel();
  const layout = resolveSidebarRowLayout(
    useClientSettings((settings) => settings.sidebarRowLayout),
  );
  // Nothing moves while dragging: a mark shows the drop spot, and the layout changes once on drop.
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const geometryRef = useRef<DragGeometry | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const focusKeyRef = useRef<string | null>(null);
  const droppedRef = useRef(false);
  const [announcement, setAnnouncement] = useState("");
  // Starts at the sidebar's own width, so cards wrap and truncate where the sidebar's do.
  const [width, setWidth] = useState(readSidebarWidth);
  // Dragging is pointer only: the dialog keeps arrow keys from reaching a keyboard drag, so arrows
  // move a focused item directly instead.
  const sensors = useSensors(
    useSensor(SidebarPointerSensor, {
      distance: 4,
      onAttach: (sensor) => {
        sensorRef.current = sensor;
      },
      onFinish: () => {
        sensorRef.current = null;
      },
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Capture Escape before child popups and release the sensor when the editor unmounts.
  useLayoutEffect(() => {
    const cancelOnEscape = (event: KeyboardEvent) => {
      const sensor = sensorRef.current;
      if (event.key !== "Escape" || dragRef.current === null || sensor === null) return;
      event.preventDefault();
      event.stopPropagation();
      sensor.cancel();
    };
    // Window capture runs before the sensor's document listener, so a move reads this position.
    const trackPointer = (event: PointerEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
    };
    window.addEventListener("keydown", cancelOnEscape, true);
    window.addEventListener("pointermove", trackPointer, { capture: true, passive: true });
    return () => {
      window.removeEventListener("keydown", cancelOnEscape, true);
      window.removeEventListener("pointermove", trackPointer, { capture: true });
      sensorRef.current?.cancel();
    };
  }, [sensorRef]);
  const updateDrag = (next: Drag | null) => {
    // Drop and Escape can arrive before React renders the latest drag state.
    dragRef.current = next;
    setDrag(next);
  };
  // The pointer itself: dnd-kit's delta counts from where the drag activated, a few pixels past
  // the press.
  const pointerRef = useRef({ x: 0, y: 0 });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lifting opens empty lines in the card; measure them once after that render, not on every pointer move.
  useLayoutEffect(() => {
    if (drag === null || geometryRef.current !== null || !cardRef.current) return;
    geometryRef.current = measureGeometry(cardRef.current, layout);
  });

  const handleDragStart = ({ active }: DragStartEvent) => {
    geometryRef.current = null;
    updateDrag({ key: String(active.id), target: null });
  };
  const targetAtPointer = (geometry: DragGeometry, key: string) =>
    dropTargetAt(geometry, layout, key, {
      x: (pointerRef.current.x - geometry.viewport.left) / geometry.scale,
      y: (pointerRef.current.y - geometry.viewport.top) / geometry.scale,
    });
  const handleDragMove = ({ active }: DragMoveEvent) => {
    const point = pointerRef.current;
    // The ghost follows the pointer through a transform; nothing else renders per move.
    if (ghostRef.current) ghostRef.current.style.transform = ghostTransform(point);
    const geometry = geometryRef.current;
    if (!geometry) return;
    const key = String(active.id);
    const target = targetAtPointer(geometry, key);
    const current = dragRef.current;
    if (current?.target?.line === target?.line && current?.target?.index === target?.index) return;
    updateDrag({ key, target });
  };
  const endDrag = () => {
    geometryRef.current = null;
    updateDrag(null);
  };
  const handleDragEnd = () => {
    // The release point decides, even when it came before the lift or the last move rendered.
    const geometry =
      geometryRef.current ?? (cardRef.current ? measureGeometry(cardRef.current, layout) : null);
    const current =
      dragRef.current && geometry
        ? { ...dragRef.current, target: targetAtPointer(geometry, dragRef.current.key) }
        : dragRef.current;
    // The drop is announced after the drag state clears.
    droppedRef.current = current?.target != null;
    if (current?.target) {
      const { line, index } = current.target;
      if (current.key === NEW_SPACER) {
        if (line !== "hidden") {
          const added = insertSidebarRowSpacer(layout, line, index);
          focusKeyRef.current = savedKeyAt(added.layout, added.key);
          saveLayout(added.layout);
        }
      } else {
        const next = moveSidebarRowToken(layout, current.key, line, index);
        focusKeyRef.current =
          findSidebarRowToken(next, current.key) === null ? null : savedKeyAt(next, current.key);
        saveLayout(next);
      }
    }
    endDrag();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A moved item remounts in the shelf or the card; refocus it before workspace focus recovery scrolls to an older control.
  useLayoutEffect(() => {
    const key = focusKeyRef.current;
    if (key === null) return;
    const element = rootRef.current?.querySelector<HTMLElement>(
      `[data-layout-key="${CSS.escape(key)}"]`,
    );
    if (!element) return;
    focusKeyRef.current = null;
    element.focus({ preventScroll: true });
  });

  const lineLabels: Record<SidebarRowLine, string> = {
    top: gt("Top", { $context: "sidebar row line" }),
    middle: gt("Middle", { $context: "sidebar row line" }),
    bottom: gt("Bottom", { $context: "sidebar row line" }),
    hidden: gt("Hidden", { $context: "sidebar row items that are not shown" }),
  };
  const applyMove = (key: string, target: DropTarget) => {
    const found = findSidebarRowToken(layout, key);
    if (!found) return;
    const next = moveSidebarRowToken(layout, key, target.line, target.index);
    if (next === layout) return;
    const item = label(found.token.id);
    if (findSidebarRowToken(next, key) === null) {
      // A removed spacer leaves focus on what now sits in its place.
      const saved = resolveSidebarRowLayout(storedSidebarRowLayout(next))[found.line];
      focusKeyRef.current = (saved[found.index] ?? saved[found.index - 1])?.key ?? null;
      setAnnouncement(gt("Removed {item}.", { item }));
    } else {
      focusKeyRef.current = savedKeyAt(next, key);
      setAnnouncement(
        gt("{item} moved to {line}, position {position} of {count}.", {
          item,
          line: lineLabels[target.line],
          position: (findSidebarRowToken(next, key)?.index ?? 0) + 1,
          count: next[target.line].length,
        }),
      );
    }
    saveLayout(next);
  };
  const moveWithKey = (key: string, event: ReactKeyboardEvent) => {
    if (key === NEW_SPACER) {
      if (event.key !== "ArrowUp" && event.key !== "Enter") return;
      event.preventDefault();
      const added = insertSidebarRowSpacer(layout, "bottom", Number.POSITIVE_INFINITY);
      focusKeyRef.current = savedKeyAt(added.layout, added.key);
      setAnnouncement(
        gt("{item} moved to {line}, position {position} of {count}.", {
          item: label("spacer"),
          line: lineLabels.bottom,
          position: added.layout.bottom.length,
          count: added.layout.bottom.length,
        }),
      );
      saveLayout(added.layout);
      return;
    }
    const found = findSidebarRowToken(layout, key);
    if (!found) return;
    if (event.key === "Backspace" || event.key === "Delete") {
      event.preventDefault();
      applyMove(key, { line: "hidden", index: Number.POSITIVE_INFINITY });
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const lineIndex = LINES.indexOf(found.line);
    const target: DropTarget | null =
      event.key === "ArrowLeft"
        ? found.index > 0
          ? { line: found.line, index: found.index - 1 }
          : null
        : event.key === "ArrowRight"
          ? found.index < layout[found.line].length - 1
            ? { line: found.line, index: found.index + 1 }
            : null
          : (() => {
              const line = LINES[lineIndex + (event.key === "ArrowUp" ? -1 : 1)];
              if (!line) return null;
              return { line, index: Math.min(found.index, layout[line].length) };
            })();
    if (target !== null) applyMove(key, target);
  };
  const addFromShelf = (key: string) => {
    if (key === NEW_SPACER) {
      moveWithKey(key, { key: "Enter", preventDefault: () => {} } as ReactKeyboardEvent);
      return;
    }
    applyMove(key, { line: "bottom", index: Number.POSITIVE_INFINITY });
  };
  const draggedId =
    drag === null
      ? null
      : drag.key === NEW_SPACER
        ? "spacer"
        : (findSidebarRowToken(layout, drag.key)?.token.id ?? null);
  const hint =
    drag === null
      ? gt("Drag off the card to hide")
      : drag.target?.line === "hidden"
        ? draggedId === "spacer"
          ? gt("Release to remove")
          : gt("Release to hide")
        : draggedId === "title" && drag.target === null
          ? gt("The title always shows")
          : null;

  return (
    <DndContext
      sensors={sensors}
      // Scrolling mid-drag would move everything away from the measured positions.
      autoScroll={false}
      accessibility={{
        screenReaderInstructions: {
          draggable: gt(
            "Use the arrow keys to move this item: left and right within its line, up and down to another line.",
          ),
        },
        announcements: {
          onDragStart: ({ active }) =>
            gt("Picked up {item}.", { item: label(tokenIdOf(layout, active.id)) }),
          onDragOver: () => undefined,
          onDragMove: () => undefined,
          onDragEnd: ({ active }) =>
            droppedRef.current
              ? gt("Dropped {item}.", { item: label(tokenIdOf(layout, active.id)) })
              : gt("Put {item} back.", { item: label(tokenIdOf(layout, active.id)) }),
          onDragCancel: ({ active }) =>
            gt("Put {item} back.", { item: label(tokenIdOf(layout, active.id)) }),
        },
      }}
      onDragStart={handleDragStart}
      onDragMove={handleDragMove}
      onDragEnd={handleDragEnd}
      onDragCancel={endDrag}
    >
      <div
        ref={rootRef}
        className="grid grid-cols-1 gap-4 sm:grid-cols-[auto_auto] sm:items-stretch"
        style={{ "--row-card-width": `${width}px` } as CSSProperties}
      >
        <div aria-live="polite" className="sr-only">
          {announcement}
        </div>
        {/* As wide as the enlarged card and its margin, so the shelf wraps instead of widening it. */}
        <div className="flex min-w-0 flex-col gap-3 sm:w-[calc(var(--row-card-width)*1.25+4rem)]">
          <Stage
            layout={layout}
            drag={drag}
            hint={hint}
            width={width}
            cardRef={cardRef}
            geometryRef={geometryRef}
            onKeyMove={moveWithKey}
          />
          <Shelf layout={layout} drag={drag} onKeyMove={moveWithKey} onAdd={addFromShelf} />
          <SameHeightSwitch layout={layout} />
        </div>
        <Samples layout={layout} width={width} onWidthChange={setWidth} />
      </div>
      {/* Portaled: the dialog animates with a transform, which would offset a fixed ghost inside it.
          The ghost must let the release through, or the next click closes the dialog. */}
      {drag !== null && draggedId !== null
        ? createPortal(
            <div
              ref={(node) => {
                ghostRef.current = node;
                if (node) node.style.transform = ghostTransform(pointerRef.current);
              }}
              aria-hidden
              className="pointer-events-none fixed top-0 left-0 z-[140]"
            >
              <ItemChip id={draggedId} className="-rotate-2 surface-floating" />
            </div>,
            document.body,
          )
        : null}
    </DndContext>
  );
}

const ghostTransform = (point: { x: number; y: number }) =>
  `translate(${point.x + 8}px, ${point.y + 8}px)`;

const tokenIdOf = (layout: SidebarRowLayout, key: string | number) =>
  findSidebarRowToken(layout, String(key))?.token.id ?? "spacer";

/** Saving renumbers spacers by position, so find the key the moved token is saved under. */
function savedKeyAt(layout: SidebarRowLayout, key: string) {
  const moved = findSidebarRowToken(layout, key);
  if (!moved) return null;
  return (
    resolveSidebarRowLayout(storedSidebarRowLayout(layout))[moved.line][moved.index]?.key ?? key
  );
}

/** While dragging, every line of the card shows, so an empty line can take a drop. */
function heldOpenLayout(layout: SidebarRowLayout): SidebarRowLayout {
  // Lines with nothing but providers and spacers fold away; a kept spacer holds them open.
  const folds = (line: SidebarRowVisibleLine) =>
    line !== "top" && !layout[line].some((token) => token.id !== "agents" && token.id !== "spacer");
  if (!CARD_LINES.some(folds)) return layout;
  const hold = (line: SidebarRowVisibleLine) =>
    folds(line)
      ? [...layout[line], { id: "spacer" as const, form: null, key: `${HOLD_PREFIX}${line}` }]
      : layout[line];
  return {
    ...layout,
    middle: hold("middle"),
    bottom: hold("bottom"),
    keepLines: ["middle", "bottom"],
  };
}

const noop = () => {};
const EMPTY_PROVIDER_ENTRIES = new Map<string, never>();

// Mulberry32: one seed gives one mix, so a re-render keeps the threads it drew.
function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PREVIEW_MIN_WIDTH = 13 * 16;
const PREVIEW_MAX_WIDTH = 22 * 16;

function readSidebarWidth() {
  try {
    return resolveInitialThreadSidebarWidth(
      getLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, Schema.Finite),
    );
  } catch {
    return resolveInitialThreadSidebarWidth(null);
  }
}

/** What a sample row needs from the environment it pretends to run in. */
function useSampleContext() {
  const m = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const environments = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const providerEntries = useAtomValue(sidebarProviderEntriesAtom);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [now] = useState(() => Date.now());
  if (environmentId === null) return null;
  const entries = providerEntries.get(environmentId) ?? EMPTY_PROVIDER_ENTRIES;
  return {
    input: {
      environmentId,
      providerInstanceId: ProviderInstanceId.make(entries.keys().next().value ?? "codex"),
      resolve: m,
      now,
    },
    entries,
    timestampFormat,
    localLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    localMachine: machines.get(environmentId) ?? "server",
  };
}

type SampleContext = NonNullable<ReturnType<typeof useSampleContext>>;

/** A sample thread drawn by the sidebar's own row, so nothing here can drift from the sidebar. */
function SampleRow(props: {
  sample: PreviewThread;
  context: SampleContext;
  layout: SidebarRowLayout;
  remoteLabel: string | null;
  /** The card being arranged shows as the sidebar's selected card, so its edges show. */
  stage?: boolean;
}) {
  const { sample, context } = props;
  return (
    <SidebarThreadRow
      preview
      itemMarks={props.stage}
      previewTerminalIds={sample.terminalIds}
      thread={sample.thread}
      variant="card"
      layout={props.layout}
      variantAction="settle"
      settlementSupported
      snoozeSupported
      pinningSupported
      isPinned={sample.pinned}
      dropVerb={null}
      dragOverPinned={false}
      sweepAction={null}
      snoozeWakeLabelText={null}
      wokeAt={sample.wokeAt}
      isActive={props.stage === true}
      isRouteThread={false}
      isOnScreen={false}
      readOpensPullRequestsInRightPanel={() => false}
      jumpLabel={null}
      environmentLabel={
        props.remoteLabel !== null && sample.remote ? props.remoteLabel : context.localLabel
      }
      environmentMachine={
        props.remoteLabel !== null && sample.remote ? "laptop" : context.localMachine
      }
      project={sample.project}
      projectDisplayName={sample.project.title}
      providerEntryByInstanceId={context.entries}
      timestampFormat={context.timestampFormat}
      onThreadClick={noop}
      onThreadActivate={noop}
      onThreadOpen={noop}
      onThreadDoubleClick={noop}
      onStartRename={noop}
      onRenameTitleChange={noop}
      onCommitRename={noop}
      onCancelRename={noop}
      isRenaming={false}
      renamingTitle=""
      onContextMenu={noop}
      onSettle={noop}
      onActionSweepStart={noop}
      onUnsettle={noop}
      onSnooze={noop}
      onUnsnooze={noop}
      onPin={noop}
      onUnpin={noop}
      onAcknowledgeWoke={noop}
    />
  );
}

/** Rows sit on the sidebar's own color and grain, as the theme previews paint theirs. */
const SIDEBAR_GROUND_CLASS_NAME =
  "rounded-card surface-grain text-sidebar-foreground [&_*]:animate-none!";
const SIDEBAR_GROUND_STYLE = { backgroundColor: "var(--color-sidebar)" };

/** The one card you arrange: the sidebar's own card, with a grab handle over each item. */
function Stage(props: {
  layout: SidebarRowLayout;
  drag: Drag | null;
  hint: string | null;
  width: number;
  cardRef: RefObject<HTMLDivElement | null>;
  geometryRef: RefObject<DragGeometry | null>;
  onKeyMove: (key: string, event: ReactKeyboardEvent) => void;
}) {
  const context = useSampleContext();
  const [boxes, setBoxes] = useState<ReadonlyMap<string, Box>>(new Map());
  const { layout, drag, cardRef } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Handles sit over items the sidebar's row lays out; their boxes can only be read after it renders.
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const measure = () => {
      const next = measureItems(card);
      setBoxes((current) => (sameBoxes(current, next) ? current : next));
    };
    measure();
    return observeResize(card, measure);
  });
  if (context === null) return null;
  const sample = stageThread(context.input);
  const shown = drag === null ? layout : heldOpenLayout(layout);
  const placed = CARD_LINES.flatMap((line) => layout[line]);
  const geometry = drag === null ? null : props.geometryRef.current;
  return (
    <div
      className={cn(
        "group/stage relative flex items-center justify-center px-8 pt-10 pb-12",
        SIDEBAR_GROUND_CLASS_NAME,
      )}
      style={SIDEBAR_GROUND_STYLE}
    >
      {drag !== null && drag.key !== NEW_SPACER ? (
        // Dims the lifted item where it sat, without touching the sidebar row's own markup.
        <style>{`[data-row-stage] [data-row-item="${CSS.escape(drag.key)}"] > * { opacity: 0.25 }`}</style>
      ) : null}
      <div
        ref={cardRef}
        data-row-stage
        // A step larger than the sidebar, so every item, even a 14px icon, is easy to grab.
        className="relative max-w-full shrink-0 [zoom:1.25]"
        style={{ width: props.width }}
      >
        <ul role="presentation" inert className="flex flex-col p-(--sidebar-content-inset)">
          <SampleRow sample={sample} context={context} layout={shown} remoteLabel={null} stage />
        </ul>
        {/* Covers the whole card, so its own hover controls and links never wake under the pointer. */}
        <div className="absolute inset-0">
          {/* A just-placed item has no box until the card has drawn it, but its handle mounts at
              once so focus can follow a move into the card. */}
          {placed.map((token) => (
            <ItemHandle
              key={token.key}
              layout={layout}
              token={token}
              box={boxes.get(token.key) ?? null}
              dragging={drag !== null}
              lifted={drag?.key === token.key}
              onKeyMove={props.onKeyMove}
            />
          ))}
          {geometry && drag ? (
            <DropMarks geometry={geometry} target={drag.target} draggedKey={drag.key} />
          ) : null}
        </div>
      </div>
      <Text
        variant="caption"
        tone="dim"
        render={<span aria-hidden className="absolute inset-x-0 bottom-3 text-center" />}
      >
        {props.hint}
      </Text>
    </div>
  );
}

/** Each line of the card while dragging, and a bar where the item will land. */
function DropMarks(props: {
  geometry: DragGeometry;
  target: DropTarget | null;
  draggedKey: string;
}) {
  const { geometry, target } = props;
  const bar =
    target && target.line !== "hidden"
      ? insertionBar(geometry, target.line, target.index, props.draggedKey)
      : null;
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0">
      {CARD_LINES.map((line) => {
        const box = geometry.lines[line];
        return (
          <div
            key={line}
            data-drop-line={line}
            className={cn(
              "absolute rounded-badge",
              target?.line === line
                ? "surface-selected-soft ring-1 ring-strong-foreground/35"
                : "surface-ghost-hover",
            )}
            style={{
              left: geometry.card.left + 4,
              width: geometry.card.width - 8,
              top: box.top - 1,
              height: box.height + 2,
            }}
          />
        );
      })}
      {bar ? (
        <div className="absolute w-0.5 rounded-full bg-strong-foreground" style={bar} />
      ) : null}
    </div>
  );
}

function insertionBar(
  geometry: DragGeometry,
  lineName: SidebarRowVisibleLine,
  index: number,
  draggedKey: string,
) {
  const line = geometry.lines[lineName];
  // The index counts the line's other items, as a move takes the dragged one out first.
  const items = geometry.items.filter((item) => item.line === lineName && item.key !== draggedKey);
  const after = items[index - 1]?.box;
  const before = items[index]?.box;
  const x = before
    ? before.left - 3
    : after
      ? after.left + after.width + 2
      : geometry.card.left + 10;
  return { left: x - 1, top: line.top - 1, height: line.height + 2 };
}

function ItemHandle(props: {
  layout: SidebarRowLayout;
  token: SidebarRowToken;
  box: Box | null;
  dragging: boolean;
  lifted: boolean;
  onKeyMove: (key: string, event: ReactKeyboardEvent) => void;
}) {
  const gt = useGT();
  const label = useItemLabel();
  const { attributes, listeners, setNodeRef } = useDraggable({ id: props.token.key });
  const name = label(props.token.id);
  const spacer = props.token.id === "spacer";
  const box = props.box ?? { left: 0, top: 0, width: 0, height: 0 };
  const width = Math.max(box.width + 4, MIN_GRAB);
  const height = Math.max(box.height, MIN_GRAB);
  return (
    <Popover>
      <PopoverTrigger
        nativeButton={false}
        render={
          <span
            ref={setNodeRef}
            {...attributes}
            {...listeners}
            onKeyDown={(event) => props.onKeyMove(props.token.key, event)}
            data-layout-key={props.token.key}
            aria-label={gt("Move {item}", { item: name })}
            className={cn(
              "group/handle absolute flex cursor-grab touch-none items-center justify-center rounded-badge outline-none active:cursor-grabbing",
              "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
              !props.dragging &&
                "group-hover/stage:ring-1 group-hover/stage:ring-foreground/8 hover:surface-ghost-hover hover:ring-foreground/30! data-popup-open:surface-ghost-hover data-popup-open:ring-1 data-popup-open:ring-foreground/30",
              props.dragging && !props.lifted && "pointer-events-none",
              props.box === null && "opacity-0",
            )}
            style={{
              left: box.left + box.width / 2 - width / 2,
              top: box.top + box.height / 2 - height / 2,
              width,
              height,
            }}
          />
        }
      >
        {spacer ? <SpacerMark /> : null}
        {props.dragging ? null : (
          <span
            aria-hidden
            className="pointer-events-none absolute bottom-full left-1/2 mb-1 hidden -translate-x-1/2 rounded-item surface-floating px-2 py-0.5 text-caption whitespace-nowrap text-foreground group-hover/handle:block group-focus-visible/handle:block group-data-popup-open/handle:hidden"
          >
            {name}
          </span>
        )}
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="start" width="md" padding="compact">
        <ItemOptions layout={props.layout} token={props.token} name={name} />
      </PopoverPopup>
    </Popover>
  );
}

/** Empty room that stretches: a line between two stops, shown while the card is pointed at. */
function SpacerMark() {
  return (
    <span
      aria-hidden
      className="pointer-events-none flex h-2 w-full items-center border-x border-foreground/35 px-0.5 opacity-0 group-hover/stage:opacity-100 group-focus-visible/handle:opacity-100"
    >
      <span className="h-px flex-1 border-t border-dashed border-foreground/35" />
    </span>
  );
}

/** What each form is called, in the item's options. */
function useFormLabel() {
  const gt = useGT();
  return (form: SidebarRowItemForm) =>
    form === "compact"
      ? gt("Icon only")
      : form === "wide"
        ? gt("Icon and name")
        : form === "truncate"
          ? gt("One line", { $context: "thread title stays on one line" })
          : gt("Wrap to two lines", { $context: "thread title may wrap" });
}

/** Icon only keeps a name, such as a computer's, off the sidebar; hover still shows it. */
function ItemOptions(props: { layout: SidebarRowLayout; token: SidebarRowToken; name: string }) {
  const gt = useGT();
  const formLabel = useFormLabel();
  const forms = sidebarRowItemForms(props.token.id);
  const { token } = props;
  return (
    <div className="flex flex-col gap-1">
      <PopoverSection label={props.name}>
        {forms.length > 0 ? (
          <ToggleGroup
            aria-label={gt("Show {item} as", { item: props.name })}
            variant="segmented"
            className="w-full"
            value={token.form ? [token.form] : []}
            onValueChange={(value) => {
              const form = forms.find((candidate) => candidate === value[0]);
              if (form) saveLayout(setSidebarRowTokenForm(props.layout, token.key, form));
            }}
          >
            {forms.map((form) => (
              <Toggle key={form} value={form} className="flex-1">
                {formLabel(form)}
              </Toggle>
            ))}
          </ToggleGroup>
        ) : null}
        {token.id === "time" ? (
          <Text variant="caption" tone="muted">
            <T>A status such as Working or Done shows in place of the time.</T>
          </Text>
        ) : token.id === "title" ? (
          <Text variant="caption" tone="muted">
            {gt("The title always shows")}
          </Text>
        ) : null}
      </PopoverSection>
      {token.id === "title" ? null : (
        <PopoverAction
          icon={token.id === "spacer" ? Trash2Icon : EyeOffIcon}
          label={token.id === "spacer" ? gt("Remove") : gt("Hide")}
          onClick={() =>
            saveLayout(
              moveSidebarRowToken(props.layout, token.key, "hidden", Number.POSITIVE_INFINITY),
            )
          }
        />
      )}
    </div>
  );
}

/** Items the card does not show, each drawn as its icon and name, plus a spacer to drag in. */
function Shelf(props: {
  layout: SidebarRowLayout;
  drag: Drag | null;
  onKeyMove: (key: string, event: ReactKeyboardEvent) => void;
  onAdd: (key: string) => void;
}) {
  const hiding = props.drag?.target?.line === "hidden";
  return (
    <div
      className={cn(
        "flex min-h-11 flex-wrap items-center gap-2 rounded-control px-2 py-1.5",
        hiding && "surface-selected-soft ring-1 ring-strong-foreground/35 ring-inset",
      )}
    >
      <Text variant="meta" tone="dim" render={<h3 />}>
        <T>Drag in</T>
      </Text>
      {props.layout.hidden.map((token) => (
        <ShelfChip
          key={token.key}
          id={token.key}
          item={token.id}
          dragging={props.drag?.key === token.key}
          onKeyMove={props.onKeyMove}
          onAdd={props.onAdd}
        />
      ))}
      <ShelfChip
        id={NEW_SPACER}
        item="spacer"
        dragging={props.drag?.key === NEW_SPACER}
        onKeyMove={props.onKeyMove}
        onAdd={props.onAdd}
      />
    </div>
  );
}

function ShelfChip(props: {
  id: string;
  item: SidebarRowItemId;
  dragging: boolean;
  onKeyMove: (key: string, event: ReactKeyboardEvent) => void;
  onAdd: (key: string) => void;
}) {
  const gt = useGT();
  const label = useItemLabel();
  const { attributes, listeners, setNodeRef } = useDraggable({ id: props.id });
  return (
    // Dimmed in the shelf while it is being carried.
    <span className={cn("flex", props.dragging && "opacity-40")}>
      <Tooltip>
        <TooltipTrigger
          render={
            <ContentButton
              ref={setNodeRef}
              variant="drag-chip"
              type="button"
              {...attributes}
              {...listeners}
              data-layout-key={props.id}
              aria-label={gt("Add {item}", { item: label(props.item) })}
              className="touch-none"
              onKeyDown={(event) => props.onKeyMove(props.id, event)}
              onClick={() => props.onAdd(props.id)}
            />
          }
        >
          <ItemFace id={props.item} />
        </TooltipTrigger>
        <TooltipPopup side="top">
          <T>Drag onto the card, or click to add it to the bottom line</T>
        </TooltipPopup>
      </Tooltip>
    </span>
  );
}

const ITEM_ICONS: Record<SidebarRowItemId, typeof TypeIcon> = {
  title: TypeIcon,
  projectIcon: SquareDashedIcon,
  projectName: FolderIcon,
  environment: LaptopIcon,
  branch: GitBranchIcon,
  terminals: TerminalIcon,
  subagents: BotIcon,
  pullRequest: PullRequestGlyph.pullRequest,
  issues: IssueGlyph.issue,
  agents: CpuIcon,
  time: ClockIcon,
  spacer: MoveHorizontalIcon,
};

function ItemFace(props: { id: SidebarRowItemId }) {
  const label = useItemLabel();
  const Icon = ITEM_ICONS[props.id];
  return (
    <>
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{label(props.id)}</span>
    </>
  );
}

/** The lifted item under the pointer, drawn like a shelf chip. */
function ItemChip(props: { id: SidebarRowItemId; className: string }) {
  return (
    <span
      className={cn(
        "flex h-6.5 items-center gap-1.5 rounded-item px-2.25 text-meta text-foreground",
        props.className,
      )}
    >
      <ItemFace id={props.id} />
    </span>
  );
}

/** Rows that fold empty lines, or rows that all keep every line. */
function SameHeightSwitch(props: { layout: SidebarRowLayout }) {
  const fixed = props.layout.keepLines.length > 0;
  return (
    <div className="px-2">
      <Label>
        <Switch
          size="sm"
          checked={fixed}
          onCheckedChange={(kept) =>
            saveLayout(
              setSidebarRowLineKept(
                setSidebarRowLineKept(props.layout, "middle", kept),
                "bottom",
                kept,
              ),
            )
          }
        />
        <Text variant="meta" tone="muted">
          <T>Same height for every card</T>
        </Text>
      </Label>
    </div>
  );
}

/** Sample threads in every status, following each change. Read only. */
function Samples(props: {
  layout: SidebarRowLayout;
  width: number;
  onWidthChange: (width: number) => void;
}) {
  const gt = useGT();
  const context = useSampleContext();
  const spansEnvironments = projectGroupsSpanEnvironments(useSidebarProjectGroups());
  const [several, setSeveral] = useState<boolean | null>(null);
  const [seed, setSeed] = useState<number | null>(null);
  if (context === null) return null;
  const threads = previewThreads({
    ...context.input,
    random: seed === null ? null : seededRandom(seed),
  });
  // With several machines, some sample threads run on a second one.
  const showsEnvironments = several ?? spansEnvironments;
  const remoteLabel = showsEnvironments
    ? gt("Studio Mac", { $context: "sample computer name" })
    : null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div
        className={cn(
          "relative h-64 max-w-full self-center sm:h-auto sm:flex-1 sm:self-auto",
          SIDEBAR_GROUND_CLASS_NAME,
        )}
        style={{ ...SIDEBAR_GROUND_STYLE, width: props.width }}
      >
        {/* Only this list scrolls, inside the height the card and shelf set. */}
        <ul
          role="presentation"
          inert
          className="absolute inset-0 flex flex-col overflow-y-auto overscroll-contain p-(--sidebar-content-inset) [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {threads.map((sample) => (
            <SampleRow
              key={sample.thread.id}
              sample={sample}
              context={context}
              layout={props.layout}
              remoteLabel={remoteLabel}
            />
          ))}
        </ul>
        <PreviewWidthHandle
          width={props.width}
          onWidthChange={(next) =>
            props.onWidthChange(
              Math.min(PREVIEW_MAX_WIDTH, Math.max(PREVIEW_MIN_WIDTH, Math.round(next))),
            )
          }
          onReset={() => props.onWidthChange(readSidebarWidth())}
        />
      </div>
      <div className="flex items-center gap-2 ps-1">
        <Label className="min-w-0 flex-1">
          <Switch
            size="sm"
            checked={showsEnvironments}
            onCheckedChange={(checked) => setSeveral(checked)}
          />
          <Text variant="meta" tone="muted" truncate>
            {gt("Multiple environments")}
          </Text>
        </Label>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Randomize", {
                  $context: "make a new random set of sample threads",
                })}
                onClick={() => setSeed(Math.floor(Math.random() * 2 ** 32))}
              />
            }
          >
            <ShuffleIcon aria-hidden />
          </TooltipTrigger>
          <TooltipPopup side="top">
            <T context="make a new random set of sample threads">Randomize</T>
          </TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
}

/** Drags the samples' right edge like the sidebar's own resize handle; the card follows. Arrow
 *  keys step it, double-click resets it. */
function PreviewWidthHandle(props: {
  width: number;
  onWidthChange: (width: number) => void;
  onReset: () => void;
}) {
  const gt = useGT();
  const dragRef = useRef<{ x: number; width: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={gt("Preview width")}
      aria-valuenow={props.width}
      tabIndex={0}
      className="absolute inset-y-0 -end-2 w-3 cursor-col-resize touch-none rounded-badge outline-none after:absolute after:inset-y-2 after:start-1/2 after:w-0.5 after:-translate-x-1/2 after:rounded-full after:bg-muted-foreground/40 hover:after:bg-primary focus-visible:after:bg-primary"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { x: event.clientX, width: props.width };
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (drag) props.onWidthChange(drag.width + event.clientX - drag.x);
      }}
      onPointerUp={() => {
        dragRef.current = null;
      }}
      onPointerCancel={() => {
        dragRef.current = null;
      }}
      onDoubleClick={props.onReset}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        props.onWidthChange(props.width + (event.key === "ArrowRight" ? 16 : -16));
      }}
    />
  );
}

/** Where a marked item of the card sits, in the card's own pixels (the dialog may be scaling in). */
function measureItems(card: HTMLElement): ReadonlyMap<string, Box> {
  const origin = card.getBoundingClientRect();
  const scale = card.offsetWidth > 0 ? origin.width / card.offsetWidth : 1;
  const boxes = new Map<string, Box>();
  for (const element of card.querySelectorAll<HTMLElement>("[data-row-item]")) {
    const key = element.dataset.rowItem ?? "";
    if (key.startsWith(HOLD_PREFIX)) continue;
    const rect = itemRect(element);
    boxes.set(key, {
      left: (rect.left - origin.left) / scale,
      top: (rect.top - origin.top) / scale,
      width: (rect.right - rect.left) / scale,
      height: (rect.bottom - rect.top) / scale,
    });
  }
  return boxes;
}

function itemRect(element: HTMLElement) {
  if (getComputedStyle(element).display !== "contents") return element.getBoundingClientRect();
  // Screen-reader-only parts measure a pixel wide wherever they sit; skip them.
  const rects = [...element.children]
    .map((child) => child.getBoundingClientRect())
    .filter((rect) => rect.width > 1 && rect.height > 1);
  if (rects.length === 0) {
    // A spacer is an empty stretch, as tall as its line.
    const own =
      element.firstElementChild?.getBoundingClientRect() ?? element.getBoundingClientRect();
    const line = element.parentElement?.getBoundingClientRect() ?? own;
    return { left: own.left, right: own.right, top: line.top, bottom: line.bottom };
  }
  return {
    left: Math.min(...rects.map((rect) => rect.left)),
    right: Math.max(...rects.map((rect) => rect.right)),
    top: Math.min(...rects.map((rect) => rect.top)),
    bottom: Math.max(...rects.map((rect) => rect.bottom)),
  };
}

function sameBoxes(a: ReadonlyMap<string, Box>, b: ReadonlyMap<string, Box>) {
  if (a.size !== b.size) return false;
  for (const [key, box] of b) {
    const other = a.get(key);
    if (
      !other ||
      Math.abs(other.left - box.left) > 0.5 ||
      Math.abs(other.top - box.top) > 0.5 ||
      Math.abs(other.width - box.width) > 0.5 ||
      Math.abs(other.height - box.height) > 0.5
    )
      return false;
  }
  return true;
}

/** Read once per drag, after lifting has opened every line of the card. */
function measureGeometry(card: HTMLElement, layout: SidebarRowLayout): DragGeometry {
  const cardRect = card.getBoundingClientRect();
  const scale = card.offsetWidth > 0 ? cardRect.width / card.offsetWidth : 1;
  const local = (rect: { left: number; top: number; right: number; bottom: number }): Box => ({
    left: (rect.left - cardRect.left) / scale,
    top: (rect.top - cardRect.top) / scale,
    width: (rect.right - rect.left) / scale,
    height: (rect.bottom - rect.top) / scale,
  });
  const surface = card.querySelector("[data-testid=sidebar-row-card]");
  const body = surface?.firstElementChild;
  const lineElements = body ? [...body.children] : [];
  const boxes = measureItems(card);
  const lines = Object.fromEntries(
    CARD_LINES.map((line, index) => [
      line,
      lineElements[index] ? local(lineElements[index].getBoundingClientRect()) : local(cardRect),
    ]),
  ) as Record<SidebarRowVisibleLine, Box>;
  return {
    viewport: { left: cardRect.left, top: cardRect.top },
    scale,
    card: local(surface?.getBoundingClientRect() ?? cardRect),
    lines,
    // In layout order, so an index counts the items that sit before it.
    items: CARD_LINES.flatMap((line) =>
      layout[line].flatMap((token) => {
        const box = boxes.get(token.key);
        return box ? [{ key: token.key, line, box }] : [];
      }),
    ),
  };
}

/** The line nearest the pointer (in card pixels) and how many of its other items sit before it;
 *  off the card hides. */
function dropTargetAt(
  geometry: DragGeometry,
  layout: SidebarRowLayout,
  key: string,
  point: { x: number; y: number },
): DropTarget | null {
  const { card } = geometry;
  const { x, y } = point;
  const margin = 16;
  const inside =
    x >= card.left - margin &&
    x <= card.left + card.width + margin &&
    y >= card.top - margin &&
    y <= card.top + card.height + margin;
  const id = key === NEW_SPACER ? "spacer" : findSidebarRowToken(layout, key)?.token.id;
  if (!inside) {
    if (id === "title" || key === NEW_SPACER) return null;
    // A hidden item dropped back on the shelf stays where it is.
    if (findSidebarRowToken(layout, key)?.line === "hidden") return null;
    return { line: "hidden", index: Number.POSITIVE_INFINITY };
  }
  const centers = CARD_LINES.map((line) => {
    const box = geometry.lines[line];
    return { line, center: box.top + box.height / 2 };
  });
  const line = centers.reduce((best, candidate) =>
    Math.abs(candidate.center - y) < Math.abs(best.center - y) ? candidate : best,
  ).line;
  const index = geometry.items.filter(
    (item) => item.line === line && item.key !== key && item.box.left + item.box.width / 2 < x,
  ).length;
  return { line, index };
}
