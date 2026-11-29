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
  GitBranchIcon,
  GripVerticalIcon,
  LaptopIcon,
  PlusIcon,
  ShuffleIcon,
  TerminalIcon,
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

import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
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
import { ProjectMonogram } from "../ProjectMonogram";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_ITEMS,
  type SidebarRowItemForm,
  type SidebarRowItemId,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
  findSidebarRowToken,
  insertSidebarRowSpacer,
  isDefaultSidebarRowLayout,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  storedSidebarRowLayout,
  withoutSidebarRowItem,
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
            <DialogPanel>
              <SidebarRowLayoutEditor />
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

function SidebarRowLayoutEditor() {
  const gt = useGT();
  const label = useItemLabel();
  const layout = resolveSidebarRowLayout(
    useClientSettings((settings) => settings.sidebarRowLayout),
  );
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
      // A spacer moved to Hidden is removed, so focus goes to its neighbour.
      const neighbour = layout[found.line][found.index + 1] ?? layout[found.line][found.index - 1];
      focusKeyRef.current = neighbour?.key ?? null;
      setAnnouncement(gt("Removed {item}.", { item }));
    } else {
      focusKeyRef.current = key;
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
          <PreviewSidebar layout={layout} />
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
        <RowHeightChoice layout={layout} />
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
      <ItemFormMenu layout={props.layout} token={props.token} name={name} />
    </span>
  );
}

/** Icon only keeps a name, such as a computer's, off the sidebar; hover still shows it. */
function ItemFormMenu(props: { layout: SidebarRowLayout; token: SidebarRowToken; name: string }) {
  const gt = useGT();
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
              saveLayout(setSidebarRowTokenForm(props.layout, props.token.key, form))
            }
          >
            {(["compact", "wide"] as const).map((form) => (
              <MenuRadioItem key={form} value={form} closeOnClick>
                <span className="flex items-center gap-3">
                  <span className="flex-1">
                    {form === "compact" ? gt("Icon only") : gt("Icon and name")}
                  </span>
                  <span className="inline-flex h-6 w-28 items-center rounded-md bg-muted px-2 text-xs">
                    <SampleItem token={{ ...props.token, form }} sample="full" />
                  </span>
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

/** A chip shows the item as the sample row draws it, so each one is easy to match. */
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
      <SampleItem token={props.token} sample="full" />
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

/** Sample threads drawn by the sidebar's own row, so the preview cannot drift from the sidebar. */
function PreviewSidebar(props: { layout: SidebarRowLayout }) {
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
  const showsEnvironments = several ?? spansEnvironments;
  // The sidebar hides Environment while every thread runs on one machine.
  const layout = showsEnvironments
    ? props.layout
    : withoutSidebarRowItem(props.layout, "environment");
  const localLabel =
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? null;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          <T>Preview</T>
        </span>
        <span className="flex items-center gap-1">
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
      <div className="flex justify-center rounded-lg border border-border/60 bg-muted/60 px-4 py-3">
        <div className="max-h-96 w-64 max-w-full overflow-y-auto rounded-md bg-sidebar text-sidebar-foreground">
          {/* Inert: the rows are pictures of the sidebar, not threads to open. */}
          <ul role="presentation" inert className="flex flex-col p-1">
            {threads.map((sample) => (
              <SidebarThreadRow
                key={sample.thread.id}
                preview
                thread={sample.thread}
                variant="card"
                layout={layout}
                variantAction="settle"
                settlementSupported
                snoozeSupported
                pinningSupported={false}
                isPinned={false}
                dropVerb={null}
                dragOverPinned={false}
                sweepAction={null}
                snoozeWakeLabelText={null}
                wokeAt={sample.wokeAt}
                isActive={false}
                isRouteThread={false}
                readOpensPullRequestsInRightPanel={() => false}
                jumpLabel={null}
                environmentLabel={
                  sample.remote
                    ? gt("Studio Mac", { $context: "sample computer name" })
                    : localLabel
                }
                environmentMachine={
                  sample.remote ? "laptop" : (machines.get(environmentId) ?? "server")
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
            ))}
          </ul>
        </div>
      </div>
    </>
  );
}

type Sample = "full" | "sparse";

/** The sample thread's value for each item; the sparse thread has only its project and title. */
function SampleItem(props: { token: SidebarRowToken; sample: Sample }) {
  const gt = useGT();
  const full = props.sample === "full";
  switch (props.token.id) {
    case "projectIcon":
      return <ProjectMonogram text="T3" color="blue" className="size-4 shrink-0" />;
    case "projectName":
      return <span className="min-w-0 truncate text-secondary-label">t3code</span>;
    case "title":
      return (
        <span className="min-w-0 truncate font-medium text-foreground">
          {full ? gt("Add dynamic workflows to mobile") : gt("Quick question about the sidebar")}
        </span>
      );
    case "time":
      // The chip says both, since a thread's status takes the time's place.
      return (
        <span className="shrink-0 text-secondary-label tabular-nums">
          {gt("Working", { $context: "thread status" })} ·{" "}
          {full ? gt("3h", { $context: "3 hours ago" }) : gt("2d", { $context: "2 days ago" })}
        </span>
      );
    case "branch":
      return full ? (
        <span className="flex min-w-0 items-center gap-1 text-secondary-label">
          <GitBranchIcon aria-hidden className="size-3 shrink-0" />
          {props.token.form === "compact" ? null : (
            <span className="min-w-0 truncate">t3/mobile-workflows</span>
          )}
        </span>
      ) : null;
    case "terminals":
      return full ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-secondary-label">
          <TerminalIcon aria-hidden className="size-3" />2
        </span>
      ) : null;
    case "pullRequest":
      return full ? (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1",
            PULL_REQUEST_STATE_PRESENTATION.open.toneClassName,
          )}
        >
          <PULL_REQUEST_STATE_PRESENTATION.open.Icon aria-hidden className="size-3" />
          18642
        </span>
      ) : null;
    case "issues":
      return full ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-secondary-label">
          <IssueGlyph.issue aria-hidden className="size-3" />2
        </span>
      ) : null;
    case "environment":
      return full ? (
        <span className="flex min-w-0 items-center gap-1 text-secondary-label">
          <LaptopIcon aria-hidden className="size-3.5 shrink-0" />
          {props.token.form === "compact" ? null : (
            <span className="min-w-0 truncate">
              {gt("Studio Mac", { $context: "sample computer name" })}
            </span>
          )}
        </span>
      ) : null;
    case "agents":
      return full ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-secondary-label">
          <BotIcon aria-hidden className="size-3" />3
        </span>
      ) : null;
    case "spacer":
      return <span className="min-w-0 flex-1" />;
  }
}

/** Two sketched choices: rows that fold empty lines, or rows that all keep every line. */
function RowHeightChoice(props: { layout: SidebarRowLayout }) {
  const gt = useGT();
  const fixed = props.layout.keepLines.length > 0;
  const setFixed = (kept: boolean) =>
    saveLayout(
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
