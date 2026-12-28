import { SubagentIcon } from "~/icons/lucideReplacement";
import {
  DndContext,
  type DragMoveEvent,
  type DragStartEvent,
  DragOverlay,
  useDraggable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  XIcon,
  ChevronDownIcon,
  ClockIcon,
  FolderIcon,
  GitBranchIcon,
  GripVerticalIcon,
  LaptopIcon,
  PlusIcon,
  ShuffleIcon,
  CpuIcon,
  TerminalIcon,
  TypeIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useAtomValue } from "@effect/atom-react";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as Schema from "effect/Schema";

import { getLocalStorageItem } from "../../hooks/useLocalStorage";
import { useSupportsMultiplePullRequests } from "../../hooks/useSupportsMultiplePullRequests";
import {
  resolveInitialThreadSidebarWidth,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "../threadSidebarWidth";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { SidebarPointerSensor } from "../Sidebar.pointer";
import { SidebarThreadRow } from "../sidebar/SidebarThreadRow";
import {
  previewThreads,
  seededPreviewRandom,
} from "@t3tools/client-runtime/thread-row-preview-threads";

import { cn, isMacPlatform } from "~/lib/utils";
import { localSidebarRowLayoutSetAt } from "../../hooks/useDefaultTheme";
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
  type StoredSidebarRowLayout,
  findSidebarRowToken,
  insertSidebarRowSpacer,
  isDefaultSidebarRowLayout,
  moveSidebarRowToken,
  moveSidebarRowTokens,
  resolveSidebarRowLayout,
  setSidebarRowTokenForm,
  sidebarRowTokenForms,
  isJoinedProject,
  joinSidebarRowProject,
  splitSidebarRowProject,
  storedSidebarRowLayout,
} from "../sidebar/sidebarRowLayout";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";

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
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The editor's layout, with a project's icon and name as one item. */
const editedLayout = (stored: StoredSidebarRowLayout) =>
  joinSidebarRowProject(resolveSidebarRowLayout(stored));

const storedLayout = (layout: SidebarRowLayout) =>
  storedSidebarRowLayout(splitSidebarRowProject(layout));

/** What a layout becomes once saved, which renumbers spacers by position. */
const savedLayout = (layout: SidebarRowLayout) => editedLayout(storedLayout(layout));

function saveLayout(layout: SidebarRowLayout) {
  updateClientSettings({
    sidebarRowLayout: storedLayout(layout),
    sidebarRowLayoutSetAt: localSidebarRowLayoutSetAt(),
  });
}

function useItemLabel() {
  const m = useMessages();
  const gt = useGT();
  return (token: SidebarRowToken) =>
    isJoinedProject(token)
      ? gt`Project`
      : m(
          SIDEBAR_ROW_ITEMS.find((item) => item.id === token.id)?.label ??
            SIDEBAR_ROW_ITEMS[0].label,
        );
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
      title={gt`Thread rows`}
      description={gt`What each thread shows in the sidebar, and where.`}
      resetAction={
        isDefault ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset sidebar thread rows to default`}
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
          <DialogTrigger render={<Button type="button" variant="outline" size="sm" />}>
            <T>Customize</T>
          </DialogTrigger>
          <DialogPopup className="max-w-[58rem]">
            <DialogHeader>
              <DialogTitle>
                <T>Thread rows</T>
              </DialogTitle>
              <DialogDescription>
                <T>
                  Click a detail to select it, then drag it to reorder it or drop it on another
                  line.
                </T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <SidebarRowLayoutEditor sensorRef={sensorRef} />
            </DialogPanel>
            <DialogFooter>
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

interface Selection {
  readonly keys: ReadonlySet<string>;
  /** Where a Shift range starts. */
  readonly anchor: string | null;
}
const NO_SELECTION: Selection = { keys: new Set(), anchor: null };

interface SelectModifiers {
  readonly toggle: boolean;
  readonly range: boolean;
}
const PLAIN_SELECT: SelectModifiers = { toggle: false, range: false };

const selectModifiers = (event: {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
}): SelectModifiers =>
  event.shiftKey
    ? { toggle: false, range: true }
    : event.metaKey || event.ctrlKey
      ? { toggle: true, range: false }
      : PLAIN_SELECT;

/** Selecting as a file list does: a press picks one, Cmd or Ctrl adds or drops one, Shift takes a run. */
function nextSelection(
  current: Selection,
  layout: SidebarRowLayout,
  key: string,
  { toggle, range }: SelectModifiers,
): Selection {
  const reached = findSidebarRowToken(layout, key);
  const start = current.anchor === null ? null : findSidebarRowToken(layout, current.anchor);
  if (range && reached && start?.line === reached.line) {
    const [from, to] = [start.index, reached.index].toSorted((left, right) => left - right);
    return {
      keys: new Set(layout[reached.line].slice(from, to! + 1).map((token) => token.key)),
      anchor: current.anchor,
    };
  }
  if (toggle || range) {
    const keys = new Set(current.keys);
    if (toggle && keys.has(key)) keys.delete(key);
    else keys.add(key);
    return { keys, anchor: key };
  }
  return { keys: new Set([key]), anchor: key };
}

const LINES = ["top", "middle", "bottom", "hidden"] as const;

function SidebarRowLayoutEditor({
  sensorRef,
}: {
  sensorRef: RefObject<SidebarPointerSensor | null>;
}) {
  const gt = useGT();
  const label = useItemLabel();
  const layout = editedLayout(useClientSettings((settings) => settings.sidebarRowLayout));
  // Nothing moves while dragging: an insertion mark shows the drop spot, and the layout changes once
  // on drop. Positions are measured when the drag starts so the mark cannot shift its own target.
  const [selection, setSelection] = useState<Selection>(NO_SELECTION);
  const selected = selection.keys;
  const [openLine, setOpenLine] = useState<SidebarRowLine>(layout.middle.length ? "middle" : "top");
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const geometryRef = useRef<DragGeometry | null>(null);
  const releaseRef = useRef<{ x: number; y: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusKeyRef = useRef<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const targetAt = (keys: ReadonlySet<string>, point: { x: number; y: number }) => {
    const geometry = geometryRef.current;
    return geometry ? dropTargetAt(geometry, layout, keys, point) : null;
  };
  /** Saves a layout and keeps `keys` selected, since saving renumbers spacers by position. */
  const commit = (next: SidebarRowLayout, keys: ReadonlySet<string>, focusKey?: string) => {
    const saved = savedLayout(next);
    const savedKey = (key: string) => {
      const found = findSidebarRowToken(next, key);
      return found ? saved[found.line][found.index]?.key : undefined;
    };
    const kept = [...keys].flatMap((key) => savedKey(key) ?? []);
    setSelection({ keys: new Set(kept), anchor: kept[0] ?? null });
    const focus = focusKey === undefined ? undefined : savedKey(focusKey);
    if (focus !== undefined) focusKeyRef.current = focus;
    saveLayout(next);
  };
  const moveSelected = (line: SidebarRowLine) => {
    const next = moveSidebarRowTokens(layout, selected, line, Number.POSITIVE_INFINITY);
    const first = [...selected].find((key) => findSidebarRowToken(next, key)?.line === line);
    if (line !== "hidden") setOpenLine(line);
    commit(next, line === "hidden" ? new Set() : selected, line === "hidden" ? undefined : first);
    setAnnouncement(
      line === "hidden"
        ? gt`Removed the selected details.`
        : gt`Moved the selected details to ${{ line: lineLabels[line] }}.`,
    );
  };
  const select = (key: string, modifiers: SelectModifiers) =>
    setSelection((current) => nextSelection(current, layout, key, modifiers));
  // Dragging is pointer only: the dialog keeps arrow keys from reaching a keyboard drag, so arrows
  // move a focused item directly instead.
  const sensors = useSensors(
    useSensor(SidebarPointerSensor, {
      distance: 4,
      touchNone: true,
      onAttach: (sensor) => {
        sensorRef.current = sensor;
      },
      onFinish: () => {
        sensorRef.current = null;
      },
      // dnd-kit reports moves from an effect after rendering, so a quick release can end the drag
      // before the last move arrives. The drop aims at the release point itself.
      onDrop: (point) => {
        releaseRef.current = point;
        return false;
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
    window.addEventListener("keydown", cancelOnEscape, true);
    return () => {
      window.removeEventListener("keydown", cancelOnEscape, true);
      sensorRef.current?.cancel();
    };
  }, [sensorRef]);
  const updateDrag = (next: Drag | null) => {
    // Drop and Escape can arrive before React renders the latest drag state.
    dragRef.current = next;
    setDrag(next);
  };

  const handleDragStart = ({ active, activatorEvent }: DragStartEvent) => {
    geometryRef.current = rootRef.current ? measureGeometry(rootRef.current, activatorEvent) : null;
    const key = String(active.id);
    // Dragging something outside the selection moves only that.
    updateDrag({ key, keys: selected.has(key) ? selected : new Set([key]), target: null });
  };
  const handleDragMove = ({ active, delta }: DragMoveEvent) => {
    const geometry = geometryRef.current;
    if (!geometry) return;
    const key = String(active.id);
    const current = dragRef.current;
    const keys = current?.keys ?? new Set([key]);
    const target = targetAt(keys, {
      x: geometry.origin.x + delta.x,
      y: geometry.origin.y + delta.y,
    });
    if (
      current?.key === key &&
      current.target?.line === target?.line &&
      current.target?.index === target?.index
    )
      return;
    updateDrag({ key, keys, target });
  };
  const endDrag = () => {
    geometryRef.current = null;
    releaseRef.current = null;
    updateDrag(null);
  };
  const handleDragEnd = () => {
    const current = dragRef.current;
    const release = releaseRef.current;
    const target = current && release ? targetAt(current.keys, release) : current?.target;
    if (current && target) {
      const next = moveSidebarRowTokens(layout, current.keys, target.line, target.index);
      if (findSidebarRowToken(next, current.key)) setOpenLine(target.line);
      commit(next, current.keys);
    }
    endDrag();
  };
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
    element.scrollIntoView({ block: "nearest" });
  });
  const handleItemKey = (key: string, event: ReactKeyboardEvent) => {
    const found = findSidebarRowToken(layout, key);
    if (!found) return;
    const tokens = layout[found.line];
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      setSelection({ keys: new Set(tokens.map((token) => token.key)), anchor: key });
      return;
    }
    if (event.key === "Escape" && selected.size > 1) {
      // The first Escape drops the selection, the next one closes the dialog.
      event.preventDefault();
      event.stopPropagation();
      setSelection({ keys: new Set([key]), anchor: key });
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      select(key, { toggle: true, range: false });
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      if (found.line === "hidden") return;
      const next = moveSidebarRowTokens(
        layout,
        selected.has(key) ? selected : new Set([key]),
        "hidden",
        0,
      );
      const stays = tokens.filter(
        (token) => findSidebarRowToken(next, token.key)?.line === found.line,
      );
      const neighbor = stays[Math.min(found.index, stays.length - 1)]?.key;
      commit(next, new Set(neighbor === undefined ? [] : [neighbor]), neighbor);
      setAnnouncement(gt`Removed the selected details.`);
      return;
    }
    if (event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      const reached = tokens[found.index + (event.key === "ArrowUp" ? -1 : 1)];
      if (!reached) return;
      select(reached.key, { toggle: false, range: true });
      focusKeyRef.current = reached.key;
      return;
    }
    if (selected.size > 1 && selected.has(key) && event.key.startsWith("Arrow")) {
      event.preventDefault();
      const staying = tokens.filter((token) => !selected.has(token.key));
      const before = tokens
        .slice(
          0,
          tokens.findIndex((token) => selected.has(token.key)),
        )
        .filter((token) => !selected.has(token.key)).length;
      const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
      const line =
        step === 0
          ? LINES[LINES.indexOf(found.line) + (event.key === "ArrowLeft" ? -1 : 1)]
          : found.line;
      if (!line || (step !== 0 && (before + step < 0 || before + step > staying.length))) return;
      const next = moveSidebarRowTokens(
        layout,
        selected,
        line,
        step === 0 ? Number.POSITIVE_INFINITY : before + step,
      );
      if (findSidebarRowToken(next, key)) setOpenLine(line);
      commit(next, selected, key);
      setAnnouncement(gt`Moved the selected details to ${{ line: lineLabels[line] }}.`);
      return;
    }
    const lineIndex = LINES.indexOf(found.line);
    const target: DropTarget | null =
      event.key === "ArrowUp"
        ? found.index > 0
          ? { line: found.line, index: found.index - 1 }
          : null
        : event.key === "ArrowDown"
          ? found.index < layout[found.line].length - 1
            ? { line: found.line, index: found.index + 1 }
            : null
          : event.key === "ArrowLeft" || event.key === "ArrowRight"
            ? (() => {
                const line = LINES[lineIndex + (event.key === "ArrowLeft" ? -1 : 1)];
                if (!line || (line === "hidden" && found.token.id === "title")) return null;
                return { line, index: Math.min(found.index, layout[line].length) };
              })()
            : null;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    if (target === null) return;
    const next = moveSidebarRowToken(layout, key, target.line, target.index);
    const item = label(found.token);
    if (findSidebarRowToken(next, key) === null) {
      // A spacer moved to Hidden is removed, so focus goes to what now sits in its place.
      const saved = savedLayout(next)[found.line];
      focusKeyRef.current = (saved[found.index] ?? saved[found.index - 1])?.key ?? null;
      setAnnouncement(gt`Removed ${{ item }}.`);
    } else {
      // Saving renumbers spacers by position, so focus the token now at the moved one's place.
      const moved = findSidebarRowToken(next, key)!;
      focusKeyRef.current = savedLayout(next)[moved.line][moved.index]?.key ?? key;
      setAnnouncement(
        gt`${{ item }} moved to ${{ line: lineLabels[target.line] }}, position ${{ position: (findSidebarRowToken(next, key)?.index ?? 0) + 1 }} of ${{ count: next[target.line].length }}.`,
      );
    }
    if (findSidebarRowToken(next, key)) setOpenLine(target.line);
    const focused = focusKeyRef.current;
    setSelection({ keys: new Set(focused === null ? [] : [focused]), anchor: focused });
    saveLayout(next);
  };
  const draggedToken = drag ? findSidebarRowToken(layout, drag.key)?.token : undefined;
  const labelOf = (key: string | number) => {
    const token = findSidebarRowToken(layout, String(key))?.token;
    return token ? label(token) : gt`Spacer`;
  };
  const lineLabels: Record<SidebarRowLine, string> = {
    top: gt({ context: "sidebar row line" })`Top`,
    middle: gt({ context: "sidebar row line" })`Middle`,
    bottom: gt({ context: "sidebar row line" })`Bottom`,
    hidden: gt({ context: "sidebar row items that are not shown" })`Hidden`,
  };

  return (
    <DndContext
      sensors={sensors}
      // Scrolling mid-drag would move everything away from the measured positions.
      autoScroll={false}
      accessibility={{
        screenReaderInstructions: {
          draggable: gt`Use the arrow keys to move this item: up and down within its line, left and right to another line.`,
        },
        announcements: {
          onDragStart: ({ active }) => gt`Picked up ${{ item: labelOf(active.id) }}.`,
          onDragOver: () => undefined,
          onDragMove: () => undefined,
          onDragEnd: ({ active }) =>
            dragRef.current?.target
              ? gt`Dropped ${{ item: labelOf(active.id) }}.`
              : gt`Put ${{ item: labelOf(active.id) }} back.`,
          onDragCancel: ({ active }) => gt`Put ${{ item: labelOf(active.id) }} back.`,
        },
      }}
      onDragStart={handleDragStart}
      onDragMove={handleDragMove}
      onDragEnd={handleDragEnd}
      onDragCancel={endDrag}
    >
      <div ref={rootRef} className="flex flex-col gap-4">
        <div aria-live="polite" className="sr-only">
          {announcement}
        </div>
        <div className="grid gap-6 min-[880px]:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
          <section className="flex min-h-0 min-w-0 flex-col gap-3 min-[880px]:min-h-[30rem]">
            <PreviewSidebar
              selectedKeys={drag?.keys ?? selected}
              layout={layout}
              onSelect={(detail, modifiers) => {
                // The row draws a project's icon and name apart; here they are one item.
                const key =
                  detail === "projectName" && !findSidebarRowToken(layout, detail)
                    ? "projectIcon"
                    : detail;
                const found = findSidebarRowToken(layout, key);
                if (!found) return;
                setOpenLine(found.line);
                select(key, modifiers);
                // Focus selects, so an item just dropped from the selection stays unfocused.
                if (!(modifiers.toggle && selected.has(key))) focusKeyRef.current = key;
              }}
            />
          </section>
          <section className="min-w-0">
            <div className="grid grid-cols-4 rounded-lg bg-muted p-1">
              {LINES.map((line) => (
                <button
                  type="button"
                  key={line}
                  data-layout-line={line}
                  aria-pressed={openLine === line}
                  className={cn(
                    "min-h-7 cursor-pointer truncate rounded-md px-1 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    openLine === line && "bg-background text-foreground shadow-xs",
                    drag?.target?.line === line && "ring-2 ring-primary",
                    line === "hidden" &&
                      draggedToken?.id === "title" &&
                      drag?.keys.size === 1 &&
                      "opacity-40",
                  )}
                  onClick={() => {
                    setOpenLine(line);
                    setSelection(NO_SELECTION);
                  }}
                >
                  <span className="flex items-center justify-center gap-1.5">
                    <span className="truncate">{lineLabels[line]}</span>
                    <span aria-hidden className="text-2xs tabular-nums opacity-60">
                      {layout[line].length}
                    </span>
                  </span>
                </button>
              ))}
            </div>
            <Lane
              key={openLine}
              labels={lineLabels}
              layout={layout}
              line={openLine}
              onSelect={select}
              onMoveSelected={moveSelected}
              selectedKeys={selected}
              tokens={layout[openLine]}
              draggingKeys={drag?.keys ?? null}
              insertAt={drag?.target?.line === openLine ? drag.target.index : null}
              onItemKey={handleItemKey}
            />
          </section>
        </div>
      </div>
      {/* The dialog animates with a transform, which would offset a fixed overlay inside it.
          Outside it, the overlay must let the release through, or the next click closes the dialog. */}
      {createPortal(
        <DragOverlay className="pointer-events-none" dropAnimation={null} zIndex={100}>
          {draggedToken ? <DraggedItems token={draggedToken} count={drag?.keys.size ?? 1} /> : null}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}

function Lane(props: {
  onSelect: (key: string, modifiers: SelectModifiers) => void;
  onMoveSelected: (line: SidebarRowLine) => void;
  selectedKeys: ReadonlySet<string>;
  labels: Record<SidebarRowLine, string>;
  layout: SidebarRowLayout;
  line: SidebarRowLine;
  tokens: ReadonlyArray<SidebarRowToken>;
  draggingKeys: ReadonlySet<string> | null;
  insertAt: number | null;
  onItemKey: (key: string, event: ReactKeyboardEvent) => void;
}) {
  const gt = useGT();
  const line = props.line;
  const pressing = useRef(false);
  const several = props.selectedKeys.size > 1;
  const { layout, tokens } = props;
  const available = LINES.filter((l) => l !== line).flatMap((l) =>
    layout[l].filter((t) => t.id !== "spacer").map((token) => ({ token, from: l })),
  );
  // The mark sits before the first item that stays past the drop spot.
  const staying = tokens.filter((token) => !props.draggingKeys?.has(token.key));
  const markBefore = props.insertAt === null ? undefined : staying[props.insertAt]?.key;
  const markAfter =
    props.insertAt !== null && markBefore === undefined ? staying.at(-1)?.key : undefined;
  return (
    <section data-layout-line={line} className="pt-3">
      <div className="flex min-h-9 items-center justify-between gap-2">
        <h3 className="text-sm font-medium">
          {several
            ? gt`${plural(
                { count: props.selectedKeys.size },
                {
                  one: part`${{ count: props.selectedKeys.size }} selected`,
                  other: part`${{ count: props.selectedKeys.size }} selected`,
                },
              )}`
            : props.labels[line]}
        </h3>
        {several ? (
          <div className="flex items-center gap-1.5">
            <Menu>
              <MenuTrigger render={<Button size="sm" variant="outline" />}>
                <T>Move to</T>
                <ChevronDownIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                {(["top", "middle", "bottom"] as const)
                  .filter((target) => target !== line)
                  .map((target) => (
                    <MenuItem key={target} onClick={() => props.onMoveSelected(target)}>
                      {props.labels[target]}
                    </MenuItem>
                  ))}
              </MenuPopup>
            </Menu>
            {line !== "hidden" ? (
              <Button size="sm" variant="outline" onClick={() => props.onMoveSelected("hidden")}>
                <T>Remove</T>
              </Button>
            ) : null}
          </div>
        ) : line !== "hidden" ? (
          <Menu>
            <MenuTrigger render={<Button size="sm" variant="outline" />}>
              <PlusIcon />
              <T>Add detail</T>
            </MenuTrigger>
            <MenuPopup align="end">
              {available.map(({ token, from }) => (
                <MenuItem
                  key={token.key}
                  onClick={() =>
                    saveLayout(moveSidebarRowToken(layout, token.key, line, tokens.length))
                  }
                >
                  <ItemFace token={token} />
                  <span className="ms-auto ps-4 text-xs text-muted-foreground">
                    {props.labels[from]}
                  </span>
                </MenuItem>
              ))}
              <MenuItem
                onClick={() =>
                  saveLayout(insertSidebarRowSpacer(layout, line, tokens.length).layout)
                }
              >
                <PlusIcon />
                <T>Spacer</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
      <div className="mt-2 flex flex-col gap-0.5">
        {tokens.map((token) => (
          <div
            key={token.key}
            onFocus={() => {
              // A press chooses for itself; focus from the keyboard follows along.
              const pressed = pressing.current;
              pressing.current = false;
              if (!pressed && !props.selectedKeys.has(token.key))
                props.onSelect(token.key, PLAIN_SELECT);
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              pressing.current = true;
              const modifiers = selectModifiers(event);
              // A plain press on a selected item may start a drag of them all, so it waits for the click.
              if (modifiers !== PLAIN_SELECT || !props.selectedKeys.has(token.key))
                props.onSelect(token.key, modifiers);
            }}
            onClick={(event) => {
              pressing.current = false;
              const onItem = (event.target as Element).closest("[data-layout-key]") !== null;
              if (several && onItem && selectModifiers(event) === PLAIN_SELECT)
                props.onSelect(token.key, PLAIN_SELECT);
            }}
            onPointerUp={() => {
              pressing.current = false;
            }}
            onPointerCancel={() => {
              pressing.current = false;
            }}
            className={cn(
              "relative rounded-lg border border-transparent select-none has-[[data-layout-key]:focus-visible]:border-ring",
              props.selectedKeys.has(token.key) && "border-foreground/15 bg-foreground/5",
              token.key === markBefore &&
                "before:absolute before:inset-x-0 before:-top-0.5 before:h-0.5 before:rounded-full before:bg-foreground",
              token.key === markAfter &&
                "after:absolute after:inset-x-0 after:-bottom-0.5 after:h-0.5 after:rounded-full after:bg-foreground",
            )}
          >
            <DraggableChip
              layout={layout}
              token={token}
              line={line}
              dragging={props.draggingKeys?.has(token.key) === true}
              selected={props.selectedKeys.has(token.key)}
              onItemKey={props.onItemKey}
            />
          </div>
        ))}
        {!tokens.length ? (
          <p className="px-4 py-5 text-xs text-muted-foreground">
            {line === "hidden" ? gt`All details are visible.` : gt`Add a detail or drag one here.`}
          </p>
        ) : null}
      </div>
      {tokens.length > 0 ? (
        <p className="mt-2 px-2 text-xs text-muted-foreground pointer-coarse:hidden">
          {tokens.length > 1
            ? gt`Hold ${{ key: isMacPlatform(navigator.platform) ? "⌘" : "Ctrl" }} or Shift to select several. ↑ and ↓ reorder, ← and → move to another line.`
            : gt`↑ and ↓ move it to another line.`}
        </p>
      ) : null}
    </section>
  );
}

function DraggableChip(props: {
  layout: SidebarRowLayout;
  token: SidebarRowToken;
  line: SidebarRowLine;
  dragging: boolean;
  selected: boolean;
  onItemKey: (key: string, event: ReactKeyboardEvent) => void;
}) {
  const gt = useGT();
  const label = useItemLabel();
  const { attributes, listeners, setNodeRef } = useDraggable({ id: props.token.key });
  const name = label(props.token);
  const singleEnvironment = useEnvironmentIdentities().length <= 1;
  const note =
    props.token.id === "environment" && props.line !== "hidden" && singleEnvironment
      ? gt`Shown with more than one environment`
      : null;
  const noteId = useId();
  return (
    <div className={cn("flex min-h-9 items-center gap-1 px-1", props.dragging && "opacity-40")}>
      <span
        ref={setNodeRef}
        {...attributes}
        {...listeners}
        aria-pressed={props.selected}
        onKeyDown={(event) => props.onItemKey(props.token.key, event)}
        data-layout-key={props.token.key}
        data-layout-item-line={props.line}
        aria-label={gt`Move ${{ item: name }}`}
        aria-describedby={
          note === null
            ? attributes["aria-describedby"]
            : `${attributes["aria-describedby"]} ${noteId}`
        }
        className="flex min-w-0 flex-1 cursor-grab touch-none items-center gap-2 rounded-md py-2 text-sm outline-none active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-4 shrink-0 text-muted-foreground/60" />
        {props.token.id === "spacer" ? (
          gt`Spacer`
        ) : note === null ? (
          <ItemFace token={props.token} />
        ) : (
          <span className="flex min-w-0 flex-col gap-0.5 text-muted-foreground">
            <ItemFace token={props.token} />
            <span id={noteId} className="ps-5 text-xs text-pretty">
              {note}
            </span>
          </span>
        )}
      </span>
      {props.token.form && !(props.line === "hidden" && isJoinedProject(props.token)) ? (
        <ItemFormMenu layout={props.layout} token={props.token} name={name} />
      ) : null}
      {props.line === "hidden" ? (
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="outline" />}>
            <T>Move to</T>
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup>
            {(["top", "middle", "bottom"] as const).map((l) => (
              <MenuItem
                key={l}
                onClick={() =>
                  saveLayout(
                    moveSidebarRowToken(props.layout, props.token.key, l, props.layout[l].length),
                  )
                }
              >
                {l === "top" ? gt`Top` : l === "middle" ? gt`Middle` : gt`Bottom`}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : props.token.id !== "title" ? (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Remove ${{ item: name }}`}
          onClick={() =>
            saveLayout(moveSidebarRowToken(props.layout, props.token.key, "hidden", 0))
          }
        >
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

/** What follows the pointer: the held item, with how many come along. */
function DraggedItems(props: { token: SidebarRowToken; count: number }) {
  if (props.count === 1) return <ItemChip token={props.token} lifted />;
  return (
    <span className="relative inline-flex max-w-full">
      <span
        aria-hidden
        className="absolute inset-0 translate-x-1 translate-y-1 rounded-md border border-foreground/15 bg-background shadow-xs"
      />
      <span className="relative max-w-full">
        <ItemChip token={props.token} lifted />
      </span>
      <span className="absolute -end-2 -top-2 grid h-4.5 min-w-4.5 place-items-center rounded-full bg-foreground px-1 text-2xs font-semibold tabular-nums text-background">
        {props.count}
      </span>
    </span>
  );
}

/** What each form is called, for the chip and its menu. */
function useFormLabel() {
  const gt = useGT();
  return (form: SidebarRowItemForm) =>
    form === "compact"
      ? gt`Icon only`
      : form === "wide"
        ? gt`Icon and name`
        : form === "truncate"
          ? gt({ context: "thread title stays on one line" })`One line`
          : gt({ context: "thread title may wrap" })`Wrap to two lines`;
}

/** Icon only keeps a name, such as a computer's, off the sidebar; hover still shows it. */
function ItemFormMenu(props: { layout: SidebarRowLayout; token: SidebarRowToken; name: string }) {
  const gt = useGT();
  const formLabel = useFormLabel();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            aria-label={gt`Show ${{ item: props.name }} as`}
          />
        }
      >
        {props.token.form ? formLabel(props.token.form) : null}
        <ChevronDownIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuGroup>
          <MenuGroupLabel>{gt`Show ${{ item: props.name }} as`}</MenuGroupLabel>
          <MenuRadioGroup
            value={props.token.form}
            onValueChange={(form: SidebarRowItemForm) =>
              saveLayout(setSidebarRowTokenForm(props.layout, props.token.key, form))
            }
          >
            {sidebarRowTokenForms(props.token).map((form) => (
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
      <span className="flex h-7 w-full items-center justify-center rounded-md border border-dashed border-muted-foreground/35 text-xs text-muted-foreground">
        <T context="flexible empty space in a layout">space</T>
      </span>
    );
  }
  return (
    <span
      className={cn(
        "inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border border-foreground/15 bg-background ps-1 pe-2 text-xs shadow-xs",
        props.lifted && "shadow-md",
        props.joined && "h-6 border-0 bg-transparent pe-0.5 shadow-none",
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
      aria-label={gt`Preview width`}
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
  selectedKeys: ReadonlySet<string>;
  layout: SidebarRowLayout;
  onSelect: (key: string, modifiers: SelectModifiers) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = usePrimaryEnvironmentId();
  const multiplePullRequestsSupported = useSupportsMultiplePullRequests(environmentId);

  const machines = useEnvironmentMachines();
  const providerEntries = useAtomValue(sidebarProviderEntriesAtom);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const spansEnvironments = useEnvironmentIdentities().length > 1;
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
    random: seed === null ? null : seededPreviewRandom(seed),
  });
  // With several machines, some sample threads run on a second one.
  const showsEnvironments = several ?? spansEnvironments;
  const layout = splitSidebarRowProject(props.layout);
  const project = findSidebarRowToken(props.layout, "projectIcon")?.token;
  const selectedDetails =
    project && isJoinedProject(project) && props.selectedKeys.has("projectIcon")
      ? new Set([...props.selectedKeys, "projectName"])
      : props.selectedKeys;
  const localLabel = gt({ context: "sample computer name" })`Laptop`;
  return (
    <>
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <h3 className="text-sm font-medium text-foreground">
          <T>Preview</T>
        </h3>
        <span className="flex flex-wrap items-center gap-1">
          <ToggleGroup
            variant="segmented"
            aria-label={gt`Preview machines`}
            value={[showsEnvironments ? "several" : "one"]}
            onValueChange={([next]) => {
              if (next) setSeveral(next === "several");
            }}
          >
            <Toggle value="one">{gt`One machine`}</Toggle>
            <Toggle value="several">{gt`Several machines`}</Toggle>
          </ToggleGroup>
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Randomize`}
            title={gt`Randomize`}
            onClick={() => setSeed(Math.floor(Math.random() * 2 ** 32))}
          >
            <ShuffleIcon aria-hidden />
          </Button>
        </span>
      </div>
      <div className="relative min-h-0 flex-1">
        {/* The whole box scrolls, so the wheel works anywhere over the preview. */}
        <div
          className={cn(
            "scrollbar-gutter-both flex justify-center overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-muted/40 px-3 py-3",
            "h-48 min-[880px]:absolute min-[880px]:inset-0 min-[880px]:h-auto",
          )}
        >
          <div
            className={cn(
              "relative h-fit max-w-full shrink-0 text-sidebar-foreground",
              "rounded-lg bg-sidebar shadow-sm ring-1 ring-border/70",
            )}
            style={{ width }}
          >
            {/* Rows hover like the sidebar's, but clicks edit details or select a row: caught here before
              any row control (Settle, Snooze, a pull request link) can act on a sample thread. */}
            <ul
              role="presentation"
              className="flex flex-col p-1 select-none"
              onClickCapture={(event) => {
                event.preventDefault();
                event.stopPropagation();
                const key = (event.target as Element).closest<HTMLElement>("[data-preview-detail]")
                  ?.dataset.previewDetail;
                if (key) {
                  props.onSelect(key, selectModifiers(event));
                  return;
                }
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
              {threads.map((sample) => (
                <SidebarThreadRow
                  key={sample.thread.id}
                  preview
                  previewDetails={selectedDetails}
                  thread={sample.thread}
                  variant="card"
                  layout={layout}
                  variantAction="settle"
                  settlementSupported={false}
                  snoozeSupported={false}
                  pinningSupported
                  multiplePullRequestsSupported={multiplePullRequestsSupported}
                  isPinned={sample.pinned}
                  dropVerb={null}
                  dragOverPinned={false}
                  sweepAction={null}
                  snoozedUntil={null}
                  wokeAt={sample.wokeAt}
                  isActive={sample.thread.id === selectedId}
                  isRouteThread={false}
                  readOpensPullRequestsInRightPanel={() => false}
                  jumpLabel={null}
                  environmentLabel={
                    !showsEnvironments
                      ? null
                      : sample.remote
                        ? gt({ context: "sample computer name" })`Studio Mac`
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
                  onUnpin={noop}
                  onAcknowledgeWoke={noop}
                />
              ))}
            </ul>
            <PreviewWidthHandle
              width={width}
              onWidthChange={(next) => setWidth(Math.max(PREVIEW_MIN_WIDTH, Math.round(next)))}
              onReset={() => setWidth(readSidebarWidth())}
            />
          </div>
        </div>
      </div>
    </>
  );
}

const ITEM_ICONS: Record<Exclude<SidebarRowItemId, "spacer">, typeof TypeIcon> = {
  title: TypeIcon,
  projectIcon: FolderIcon,
  projectName: FolderIcon,
  environment: LaptopIcon,
  branch: GitBranchIcon,
  terminals: TerminalIcon,
  subagents: SubagentIcon,
  pullRequest: PullRequestGlyph.pullRequest,
  issues: IssueGlyph.issue,
  agents: CpuIcon,
  time: ClockIcon,
};

function ItemFace(props: { token: SidebarRowToken }) {
  const label = useItemLabel();
  if (props.token.id === "spacer") return null;
  const Icon = ITEM_ICONS[props.token.id];
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{label(props.token)}</span>
    </span>
  );
}

type DropTarget = { line: SidebarRowLine; index: number };
type Drag = { key: string; keys: ReadonlySet<string>; target: DropTarget | null };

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
  layout: SidebarRowLayout,
  keys: ReadonlySet<string>,
  point: { x: number; y: number },
): DropTarget | null {
  const lane = geometry.lines.find(
    ({ rect }) =>
      point.x >= rect.left &&
      point.x <= rect.right &&
      point.y >= rect.top &&
      point.y <= rect.bottom,
  );
  if (!lane) return null;
  if (lane.line === "hidden" && keys.size === 1 && keys.has("title")) return null;
  // Only the open line's items are on screen. Another line takes the drop at its end.
  if (!geometry.items.some((item) => item.line === lane.line))
    return { line: lane.line, index: layout[lane.line].length };
  const index = geometry.items.filter(
    (item) =>
      item.line === lane.line &&
      !keys.has(item.key) &&
      item.rect.top + item.rect.height / 2 < point.y,
  ).length;
  return { line: lane.line, index };
}
