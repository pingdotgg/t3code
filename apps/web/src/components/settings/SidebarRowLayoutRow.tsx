import {
  DndContext,
  type DragMoveEvent,
  type DragStartEvent,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { T, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  ChevronDownIcon,
  ClockIcon,
  FolderIcon,
  GitBranchIcon,
  GripVerticalIcon,
  LaptopIcon,
  PlusIcon,
  ShuffleIcon,
  CpuIcon,
  SquareDashedIcon,
  TerminalIcon,
  TypeIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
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
import { SidebarThreadRow } from "../sidebar/SidebarThreadRow";
import { previewThreads } from "./sidebarRowPreviewThreads";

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
  findSidebarRowToken,
  hasStoredSidebarRowLayout,
  insertSidebarRowSpacer,
  isDefaultSidebarRowLayout,
  moveSidebarRowToken,
  resolvePinnedSidebarRowLayout,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  sidebarRowItemForms,
  storedPinnedSidebarRowLayout,
  storedSidebarRowLayout,
} from "../sidebar/sidebarRowLayout";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { Radio, RadioGroup } from "../ui/radio-group";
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
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** Which rows a layout is for. Pinned threads use the normal one until theirs is edited. */
type LayoutTarget = "normal" | "pinned";
type SaveLayout = (layout: SidebarRowLayout) => void;

function useRowLayouts() {
  const storedNormal = useClientSettings((settings) => settings.sidebarRowLayout);
  const storedPinned = useClientSettings((settings) => settings.sidebarPinnedRowLayout);
  const normal = resolveSidebarRowLayout(storedNormal);
  const save: Record<LayoutTarget, SaveLayout> = {
    normal: (layout) => updateClientSettings({ sidebarRowLayout: storedSidebarRowLayout(layout) }),
    pinned: (layout) =>
      updateClientSettings({
        sidebarPinnedRowLayout: storedPinnedSidebarRowLayout(layout, normal),
      }),
  };
  return {
    normal,
    pinned: resolvePinnedSidebarRowLayout(storedPinned, storedNormal),
    pinnedFollowsNormal: !hasStoredSidebarRowLayout(storedPinned),
    save,
  };
}

function useItemLabel() {
  const m = useMessages();
  return (id: SidebarRowItemId) =>
    m(SIDEBAR_ROW_ITEMS.find((item) => item.id === id)?.label ?? SIDEBAR_ROW_ITEMS[0].label);
}

export function SidebarRowLayoutRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const layouts = useRowLayouts();
  const isDefault = isDefaultSidebarRowLayout(layouts.normal) && layouts.pinnedFollowsNormal;
  return (
    <SettingsRow
      {...searchableSetting("sidebar-row-layout")}
      description={gt("Choose what sidebar thread cards show, and where.")}
      resetAction={
        isDefault ? null : (
          <SettingResetButton
            ariaLabel={gt("Reset sidebar thread rows to default")}
            onClick={() =>
              updateClientSettings({ sidebarRowLayout: {}, sidebarPinnedRowLayout: {} })
            }
          />
        )
      }
      control={
        <Dialog>
          <DialogTrigger
            render={<Button type="button" variant="outline" size="sm" className="w-full sm:w-40" />}
          >
            <T>Customize</T>
          </DialogTrigger>
          <DialogPopup className="max-w-3xl">
            <DialogHeader>
              <DialogTitle>
                <T>Sidebar thread rows</T>
              </DialogTitle>
              <DialogDescription>
                <T>Choose what each thread row shows, and where.</T>
              </DialogDescription>
            </DialogHeader>
            <SidebarRowLayoutDialogBody />
          </DialogPopup>
        </Dialog>
      }
    />
  );
}

function SidebarRowLayoutDialogBody() {
  const gt = useGT();
  const layouts = useRowLayouts();
  const [target, setTarget] = useState<LayoutTarget>("normal");
  const doneRef = useRef<HTMLButtonElement>(null);
  const canReset =
    target === "pinned" ? !layouts.pinnedFollowsNormal : !isDefaultSidebarRowLayout(layouts.normal);
  return (
    <>
      <DialogPanel>
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <ToggleGroup
              aria-label={gt("Threads to lay out")}
              value={[target]}
              onValueChange={(values) => {
                const next = values[0];
                if (next === "normal" || next === "pinned") setTarget(next);
              }}
            >
              <Toggle value="normal">
                <T context="the sidebar layout for threads that are not pinned">Threads</T>
              </Toggle>
              <Toggle value="pinned">
                <T context="the sidebar layout for pinned threads">Pinned threads</T>
              </Toggle>
            </ToggleGroup>
            {target === "pinned" ? (
              <span className="text-xs text-muted-foreground">
                {layouts.pinnedFollowsNormal ? (
                  <T>Pinned threads look like other threads until you change this layout.</T>
                ) : (
                  <T>Pinned threads have their own layout. Reset to match other threads again.</T>
                )}
              </span>
            ) : null}
          </div>
          {/* Keyed, so a drag or a focused item never carries over to the other layout. */}
          <SidebarRowLayoutEditor
            key={target}
            target={target}
            normal={layouts.normal}
            pinned={layouts.pinned}
            save={layouts.save[target]}
          />
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button
          type="button"
          variant="ghost"
          disabled={!canReset}
          onClick={() => {
            if (target === "pinned") updateClientSettings({ sidebarPinnedRowLayout: {} });
            else layouts.save.normal(DEFAULT_SIDEBAR_ROW_LAYOUT);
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
    </>
  );
}

const LINES = ["top", "middle", "bottom", "hidden"] as const;

function SidebarRowLayoutEditor(props: {
  target: LayoutTarget;
  normal: SidebarRowLayout;
  pinned: SidebarRowLayout;
  save: SaveLayout;
}) {
  const gt = useGT();
  const label = useItemLabel();
  const layout = props[props.target];
  const saveLayout = props.save;
  // Nothing moves while dragging: an insertion mark shows the drop spot, and the layout changes once
  // on drop. Positions are measured when the drag starts so the mark cannot shift its own target.
  const [drag, setDrag] = useState<Drag | null>(null);
  // The drop reads the latest target, which a release in the same frame as a move has not rendered.
  const dragRef = useRef<Drag | null>(null);
  const geometryRef = useRef<DragGeometry | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusKeyRef = useRef<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // Dragging is pointer only: the dialog keeps arrow keys from reaching a keyboard drag, so arrows
  // move a focused item directly instead.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const updateDrag = (next: Drag | null) => {
    dragRef.current = next;
    setDrag(next);
  };

  const handleDragStart = ({ active, activatorEvent }: DragStartEvent) => {
    geometryRef.current = rootRef.current ? measureGeometry(rootRef.current, activatorEvent) : null;
    updateDrag({ key: String(active.id), target: null });
  };
  const handleDragMove = ({ active, delta }: DragMoveEvent) => {
    const geometry = geometryRef.current;
    if (!geometry) return;
    const key = String(active.id);
    const target = dropTargetAt(geometry, key, findSidebarRowToken(layout, key)?.token.id, {
      x: geometry.origin.x + delta.x,
      y: geometry.origin.y + delta.y,
    });
    const current = dragRef.current;
    if (
      current?.key === key &&
      current.target?.line === target?.line &&
      current.target?.index === target?.index
    )
      return;
    updateDrag({ key, target });
  };
  const endDrag = () => {
    geometryRef.current = null;
    updateDrag(null);
  };
  const handleDragEnd = () => {
    const current = dragRef.current;
    if (current?.target)
      saveLayout(
        moveSidebarRowToken(layout, current.key, current.target.line, current.target.index),
      );
    endDrag();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape must cancel the drag before the dialog's own Escape handler closes the dialog.
  useEffect(() => {
    if (drag === null) return;
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      endDrag();
    };
    window.addEventListener("keydown", cancelOnEscape, true);
    return () => window.removeEventListener("keydown", cancelOnEscape, true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A moved item remounts in its new line; refocus it before workspace focus recovery scrolls to an older control.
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
  const moveWithKey = (key: string, event: ReactKeyboardEvent) => {
    const found = findSidebarRowToken(layout, key);
    if (!found) return;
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
          : event.key === "ArrowUp" || event.key === "ArrowDown"
            ? (() => {
                const line = LINES[lineIndex + (event.key === "ArrowUp" ? -1 : 1)];
                if (!line || (line === "hidden" && found.token.id === "title")) return null;
                return { line, index: Math.min(found.index, layout[line].length) };
              })()
            : null;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    if (target === null) return;
    const next = moveSidebarRowToken(layout, key, target.line, target.index);
    const item = label(found.token.id);
    if (findSidebarRowToken(next, key) === null) {
      // A spacer moved to Hidden is removed, so focus goes to what now sits in its place.
      const saved = resolveSidebarRowLayout(storedSidebarRowLayout(next))[found.line];
      focusKeyRef.current = (saved[found.index] ?? saved[found.index - 1])?.key ?? null;
      setAnnouncement(gt("Removed {item}.", { item }));
    } else {
      // Saving renumbers spacers by position, so focus the token now at the moved one's place.
      const moved = findSidebarRowToken(next, key)!;
      focusKeyRef.current =
        resolveSidebarRowLayout(storedSidebarRowLayout(next))[moved.line][moved.index]?.key ?? key;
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
  const draggedToken = drag ? findSidebarRowToken(layout, drag.key)?.token : undefined;
  const lineLabels: Record<SidebarRowLine, string> = {
    top: gt("Top", { $context: "sidebar row line" }),
    middle: gt("Middle", { $context: "sidebar row line" }),
    bottom: gt("Bottom", { $context: "sidebar row line" }),
    hidden: gt("Hidden", { $context: "sidebar row items that are not shown" }),
  };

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
            dragRef.current?.target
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
      <div ref={rootRef} className="flex flex-col gap-5">
        <div aria-live="polite" className="sr-only">
          {announcement}
        </div>
        <section className="flex flex-col gap-2">
          <PreviewSidebar target={props.target} normal={props.normal} pinned={props.pinned} />
        </section>
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              <T>Layout · drag items to move them</T>
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() =>
                saveLayout(
                  insertSidebarRowSpacer(layout, "bottom", Number.POSITIVE_INFINITY).layout,
                )
              }
            >
              <PlusIcon aria-hidden />
              <T context="flexible empty space in a layout">Spacer</T>
            </Button>
          </div>
          <div className="flex flex-col gap-1.5">
            {LINES.map((line) => (
              <Lane
                key={line}
                layout={layout}
                line={line}
                label={lineLabels[line]}
                tokens={layout[line]}
                draggingKey={drag?.key ?? null}
                insertAt={drag?.target?.line === line ? drag.target.index : null}
                refusesDrag={line === "hidden" && draggedToken?.id === "title"}
                onKeyMove={moveWithKey}
                onChange={saveLayout}
              />
            ))}
          </div>
        </section>
        <p className="-mt-3 text-muted-foreground text-xs">
          <T>
            A thread's status, such as Working or Done, shows in place of its time. With the time
            hidden, the status stays at the end of the top line.
          </T>
        </p>
        <RowHeightChoice layout={layout} onChange={saveLayout} />
      </div>
      {/* The dialog animates with a transform, which would offset a fixed overlay inside it. */}
      {createPortal(
        <DragOverlay dropAnimation={null} zIndex={100}>
          {draggedToken ? <ItemChip token={draggedToken} lifted /> : null}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}

const tokenIdOf = (layout: SidebarRowLayout, key: string | number) =>
  findSidebarRowToken(layout, String(key))?.token.id ?? "spacer";

function Lane(props: {
  layout: SidebarRowLayout;
  line: SidebarRowLine;
  label: string;
  tokens: ReadonlyArray<SidebarRowToken>;
  draggingKey: string | null;
  insertAt: number | null;
  refusesDrag: boolean;
  onKeyMove: (key: string, event: ReactKeyboardEvent) => void;
  onChange: SaveLayout;
}) {
  const hidden = props.line === "hidden";
  // The insertion index skips the dragged item, matching how a move removes it first.
  const nodes: ReactNode[] = [];
  let position = 0;
  const marker = <span key="insert" aria-hidden className={INSERTION_MARK_CLASS_NAME} />;
  for (const token of props.tokens) {
    if (props.insertAt === position && token.key !== props.draggingKey) nodes.push(marker);
    if (token.key !== props.draggingKey) position++;
    nodes.push(
      <DraggableChip
        key={token.key}
        layout={props.layout}
        token={token}
        line={props.line}
        dragging={token.key === props.draggingKey}
        onKeyMove={props.onKeyMove}
        onChange={props.onChange}
      />,
    );
  }
  if (props.insertAt !== null && props.insertAt >= position) nodes.push(marker);
  return (
    <div
      data-layout-line={props.line}
      role="group"
      aria-label={props.label}
      className={cn(
        "flex min-h-11 items-center gap-3 rounded-lg px-3 py-1.5",
        hidden ? "border border-dashed border-border" : "bg-muted/50",
        props.insertAt !== null && "bg-accent/50 ring-1 ring-ring/50 ring-inset",
        props.refusesDrag && "opacity-50",
      )}
    >
      <span className="w-14 shrink-0 text-xs text-muted-foreground">{props.label}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {nodes}
        {hidden && props.tokens.length === 0 && props.insertAt === null ? (
          <span className="text-xs text-muted-foreground/70">
            <T>Drop an item here to hide it.</T>
          </span>
        ) : null}
      </div>
    </div>
  );
}

function DraggableChip(props: {
  layout: SidebarRowLayout;
  token: SidebarRowToken;
  line: SidebarRowLine;
  dragging: boolean;
  onKeyMove: (key: string, event: ReactKeyboardEvent) => void;
  onChange: SaveLayout;
}) {
  const gt = useGT();
  const label = useItemLabel();
  const { attributes, listeners, setNodeRef } = useDraggable({ id: props.token.key });
  const name = label(props.token.id);
  const chip = (
    <span
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      onKeyDown={(event) => props.onKeyMove(props.token.key, event)}
      data-layout-key={props.token.key}
      data-layout-item-line={props.line}
      aria-label={gt("Move {item}", { item: name })}
      className={cn(
        "cursor-grab touch-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing",
        props.token.id === "spacer" && "min-w-16 flex-1",
        props.dragging && props.token.form === null && "opacity-40",
      )}
    >
      <ItemChip token={props.token} joined={props.token.form !== null} />
    </span>
  );
  if (props.token.id === "spacer") return chip;
  const tooltip = (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipPopup side="top">{name}</TooltipPopup>
    </Tooltip>
  );
  if (props.token.form === null) return tooltip;
  return (
    <span
      className={cn(
        "inline-flex h-7 items-center rounded-md border border-border bg-background pe-0.5",
        props.dragging && "opacity-40",
      )}
    >
      {tooltip}
      <ItemFormMenu
        layout={props.layout}
        token={props.token}
        name={name}
        onChange={props.onChange}
      />
    </span>
  );
}

/** What each form is called, for the chip and its menu. */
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
function ItemFormMenu(props: {
  layout: SidebarRowLayout;
  token: SidebarRowToken;
  name: string;
  onChange: SaveLayout;
}) {
  const gt = useGT();
  const formLabel = useFormLabel();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt("Show {item} as", { item: props.name })}
          />
        }
      >
        <ChevronDownIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuGroup>
          <MenuGroupLabel>{gt("Show {item} as", { item: props.name })}</MenuGroupLabel>
          <MenuRadioGroup
            value={props.token.form}
            onValueChange={(form: SidebarRowItemForm) =>
              props.onChange(setSidebarRowTokenForm(props.layout, props.token.key, form))
            }
          >
            {sidebarRowItemForms(props.token.id).map((form) => (
              <MenuRadioItem key={form} value={form} closeOnClick>
                <span className="flex items-center gap-3">
                  <span className="flex-1">{formLabel(form)}</span>
                  <span className="flex size-3.5 shrink-0">
                    <MenuRadioItemIndicator />
                  </span>
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

/** A chip names its item; the preview above shows how the sidebar draws it. */
function ItemChip(props: { token: SidebarRowToken; lifted?: boolean; joined?: boolean }) {
  if (props.token.id === "spacer") {
    return (
      <span className="flex h-7 w-full items-center justify-center rounded-md border border-dashed border-muted-foreground/35 text-xs text-muted-foreground/60">
        <T context="flexible empty space in a layout">space</T>
      </span>
    );
  }
  return (
    <span
      className={cn(
        "inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md border border-border bg-background ps-1 pe-2 text-xs",
        props.lifted && "shadow-md",
        props.joined && "h-6 border-0 bg-transparent pe-0.5",
      )}
    >
      <GripVerticalIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/50" />
      <ItemFace token={props.token} />
      {props.lifted && props.token.form ? (
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      ) : null}
    </span>
  );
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

function readSidebarWidth() {
  try {
    return resolveInitialThreadSidebarWidth(
      getLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, Schema.Finite),
    );
  } catch {
    return resolveInitialThreadSidebarWidth(null);
  }
}

/** Drags the preview's right edge like the sidebar's own resize handle; the column is centered,
 *  so it grows by twice the pointer's travel. Arrow keys step it, double-click resets it. */
function PreviewWidthHandle(props: {
  width: number;
  onWidthChange: (width: number) => void;
  onReset: () => void;
}) {
  const gt = useGT();
  const dragRef = useRef<{ x: number; width: number } | null>(null);
  // The column cannot outgrow the preview box, so neither can the width it is given.
  const fit = (handle: HTMLElement, width: number) => {
    const box = handle.parentElement?.parentElement;
    const room = box ? box.clientWidth - 32 : Number.POSITIVE_INFINITY;
    props.onWidthChange(Math.min(width, room));
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={gt("Preview width")}
      aria-valuenow={props.width}
      tabIndex={0}
      className="absolute inset-y-0 -end-2 w-3 cursor-col-resize touch-none rounded-sm outline-none after:absolute after:inset-y-2 after:start-1/2 after:w-0.5 after:-translate-x-1/2 after:rounded-full after:bg-border hover:after:bg-primary/60 focus-visible:after:bg-primary"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { x: event.clientX, width: props.width };
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (drag) fit(event.currentTarget, drag.width + (event.clientX - drag.x) * 2);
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
        fit(event.currentTarget, props.width + (event.key === "ArrowRight" ? 16 : -16));
      }}
    />
  );
}

/** Sample threads drawn by the sidebar's own row, so the preview cannot drift from the sidebar. */
function PreviewSidebar(props: {
  target: LayoutTarget;
  normal: SidebarRowLayout;
  pinned: SidebarRowLayout;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const environments = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const providerEntries = useAtomValue(sidebarProviderEntriesAtom);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const spansEnvironments = projectGroupsSpanEnvironments(useSidebarProjectGroups());
  const [several, setSeveral] = useState<boolean | null>(null);
  const [seed, setSeed] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Starts at the sidebar's own width, so the preview wraps and truncates where the sidebar does.
  const [width, setWidth] = useState(readSidebarWidth);
  const [now] = useState(() => Date.now());
  if (environmentId === null) return null;
  const entries = providerEntries.get(environmentId) ?? EMPTY_PROVIDER_ENTRIES;
  const threads = previewThreads({
    environmentId,
    providerInstanceId: ProviderInstanceId.make(entries.keys().next().value ?? "codex"),
    resolve: m,
    now,
    random: seed === null ? null : seededRandom(seed),
  });
  // With several machines, some sample threads run on a second one.
  const showsEnvironments = several ?? spansEnvironments;
  const localLabel =
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? null;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          <T>Preview</T>
        </span>
        <span className="flex flex-wrap items-center gap-1">
          {[false, true].map((value) => (
            <Button
              key={String(value)}
              type="button"
              size="xs"
              variant={showsEnvironments === value ? "secondary" : "ghost-muted"}
              aria-pressed={showsEnvironments === value}
              onClick={() => setSeveral(value)}
            >
              {value ? gt("Multiple environments") : gt("One environment")}
            </Button>
          ))}
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            onClick={() => setSeed(Math.floor(Math.random() * 2 ** 32))}
          >
            <ShuffleIcon aria-hidden />
            <T context="make a new random set of sample threads">Randomize</T>
          </Button>
        </span>
      </div>
      {/* The whole box scrolls, so the wheel works anywhere over the preview. */}
      <div className="flex max-h-96 justify-center overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-muted/60 px-4 py-3 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div
          className="relative h-fit max-w-full shrink-0 rounded-md bg-sidebar text-sidebar-foreground"
          style={{ width }}
        >
          {/* Rows hover like the sidebar's, but a click only selects one: caught here before
              any row control (Settle, Snooze, a pull request link) can act on a sample thread. */}
          <ul
            role="presentation"
            className="flex flex-col p-1"
            onClickCapture={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const row = (event.target as Element).closest<HTMLElement>("[data-thread-item]");
              const id = row?.dataset.threadItem?.split(":").at(-1) ?? null;
              setSelectedId((current) => (current === id ? null : id));
            }}
            onContextMenuCapture={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onDoubleClickCapture={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            {threads.map((sample) => {
              // Editing the pinned layout pins every sample, so each one shows it.
              const isPinned = props.target === "pinned" || sample.pinned;
              return (
                <SidebarThreadRow
                  key={sample.thread.id}
                  preview
                  thread={sample.thread}
                  variant="card"
                  layout={isPinned ? props.pinned : props.normal}
                  variantAction="settle"
                  settlementSupported
                  snoozeSupported
                  pinningSupported
                  isPinned={isPinned}
                  dropVerb={null}
                  dragOverPinned={false}
                  sweepAction={null}
                  snoozeWakeLabelText={null}
                  wokeAt={sample.wokeAt}
                  isActive={sample.thread.id === selectedId}
                  isRouteThread={false}
                  readOpensPullRequestsInRightPanel={() => false}
                  jumpLabel={null}
                  environmentLabel={
                    showsEnvironments && sample.remote
                      ? gt("Studio Mac", { $context: "sample computer name" })
                      : localLabel
                  }
                  environmentMachine={
                    showsEnvironments && sample.remote
                      ? "laptop"
                      : (machines.get(environmentId) ?? "server")
                  }
                  project={sample.project}
                  projectDisplayName={sample.project.title}
                  providerEntryByInstanceId={entries}
                  timestampFormat={timestampFormat}
                  onThreadClick={noop}
                  onThreadActivate={noop}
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
            })}
          </ul>
          <PreviewWidthHandle
            width={width}
            onWidthChange={(next) => setWidth(Math.max(PREVIEW_MIN_WIDTH, Math.round(next)))}
            onReset={() => setWidth(readSidebarWidth())}
          />
        </div>
      </div>
    </>
  );
}

const ITEM_ICONS: Record<Exclude<SidebarRowItemId, "spacer">, typeof TypeIcon> = {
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
};

function ItemFace(props: { token: SidebarRowToken }) {
  const label = useItemLabel();
  const formLabel = useFormLabel();
  if (props.token.id === "spacer") return null;
  const Icon = ITEM_ICONS[props.token.id];
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{label(props.token.id)}</span>
      {props.token.form ? (
        <span className="shrink-0 text-muted-foreground/70">{formLabel(props.token.form)}</span>
      ) : null}
    </span>
  );
}

/** Two sketched choices: rows that fold empty lines, or rows that all keep every line. */
function RowHeightChoice(props: { layout: SidebarRowLayout; onChange: SaveLayout }) {
  const gt = useGT();
  const fixed = props.layout.keepLines.length > 0;
  const setFixed = (kept: boolean) =>
    props.onChange(
      setSidebarRowLineKept(setSidebarRowLineKept(props.layout, "middle", kept), "bottom", kept),
    );
  return (
    <section className="flex flex-col gap-2">
      <span id="sidebar-row-height-label" className="text-xs text-muted-foreground">
        <T>Row height</T>
      </span>
      <RadioGroup
        aria-labelledby="sidebar-row-height-label"
        value={fixed ? "same" : "fit"}
        onValueChange={(value) => setFixed(value === "same")}
        className="grid grid-cols-1 sm:grid-cols-2"
      >
        {(["fit", "same"] as const).map((choice) => (
          <label
            key={choice}
            className={cn(
              "flex cursor-pointer items-center gap-3 rounded-lg border p-2.5 text-sm",
              (choice === "same") === fixed ? "border-ring/60 bg-accent/40" : "border-border",
            )}
          >
            <HeightSketch same={choice === "same"} />
            <Radio value={choice} />
            {choice === "same" ? gt("Same height") : gt("Fit each thread")}
          </label>
        ))}
      </RadioGroup>
    </section>
  );
}

// Lines each sketched thread has: one full, one with only a title, one without a last line.
const SKETCH_ROWS = [
  { key: "full", lines: [true, true, true] },
  { key: "title-only", lines: [false, true, false] },
  { key: "no-last-line", lines: [true, true, false] },
] as const;
const SKETCH_LINES = ["project", "title", "details"] as const;
const SKETCH_LINE_WIDTHS = ["w-3/5", "w-full", "w-4/5"] as const;

function HeightSketch(props: { same: boolean }) {
  // Fit each thread drops a thread's empty lines; Same height keeps them as blank space.
  return (
    <span
      aria-hidden
      className="flex w-24 shrink-0 flex-col gap-1 rounded-md bg-muted p-1.5 ring-1 ring-border ring-inset"
    >
      {SKETCH_ROWS.map(({ key, lines }) => (
        <span
          key={key}
          className="flex flex-col gap-1 rounded-sm bg-background px-2 py-1.5 ring-1 ring-border/70"
        >
          {SKETCH_LINES.map((name, line) =>
            lines[line] || props.same ? (
              <span
                key={name}
                className={cn(
                  "h-1 rounded-full",
                  SKETCH_LINE_WIDTHS[line],
                  lines[line] && (line === 1 ? "bg-foreground/70" : "bg-muted-foreground/50"),
                )}
              />
            ) : null,
          )}
        </span>
      ))}
    </span>
  );
}

const INSERTION_MARK_CLASS_NAME =
  // Negative margins cancel the lane's gap, so the mark does not push items aside.
  "-mx-[4px] h-5 w-0.5 shrink-0 rounded-full bg-primary";

type DropTarget = { line: SidebarRowLine; index: number };
type Drag = { key: string; target: DropTarget | null };

interface DragGeometry {
  origin: { x: number; y: number };
  lines: ReadonlyArray<{ line: SidebarRowLine; rect: DOMRect }>;
  items: ReadonlyArray<{ key: string; line: SidebarRowLine; rect: DOMRect }>;
}

function measureGeometry(root: HTMLElement, activatorEvent: Event): DragGeometry {
  const pointer = activatorEvent as PointerEvent;
  return {
    origin: { x: pointer.clientX ?? 0, y: pointer.clientY ?? 0 },
    lines: [...root.querySelectorAll<HTMLElement>("[data-layout-line]")].map((element) => ({
      line: element.dataset.layoutLine as SidebarRowLine,
      rect: element.getBoundingClientRect(),
    })),
    items: [...root.querySelectorAll<HTMLElement>("[data-layout-key]")].map((element) => ({
      key: element.dataset.layoutKey ?? "",
      line: element.dataset.layoutItemLine as SidebarRowLine,
      rect: element.getBoundingClientRect(),
    })),
  };
}

/** The lane under the pointer, and how many of its other items sit before the pointer. */
function dropTargetAt(
  geometry: DragGeometry,
  key: string,
  tokenId: SidebarRowItemId | undefined,
  point: { x: number; y: number },
): DropTarget | null {
  const lane = geometry.lines.find(
    ({ rect }) => point.y >= rect.top - 4 && point.y <= rect.bottom + 4,
  );
  if (!lane) return null;
  if (lane.line === "hidden" && tokenId === "title") return null;
  const index = geometry.items.filter(
    (item) =>
      item.line === lane.line &&
      item.key !== key &&
      (item.rect.bottom < point.y ||
        (item.rect.top <= point.y && item.rect.left + item.rect.width / 2 < point.x)),
  ).length;
  return { line: lane.line, index };
}
