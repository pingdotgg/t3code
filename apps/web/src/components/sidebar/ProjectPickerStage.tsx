import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  ListChecksIcon,
  PinIcon,
  PinOffIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { formatRelativeElapsed } from "../../timestampFormat";
import { cn } from "~/lib/utils";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { ComboboxGridList, ComboboxSearchInput, ComboboxSheetPopup } from "../ui/combobox";
import { Kbd } from "../ui/kbd";
import { ScrollArea } from "../ui/scroll-area";
import {
  arrangeInColumns,
  projectPickerActivity,
  projectPickerListColumns,
  projectPickerTileCount,
  type ProjectPickerActivity,
  type ProjectPickerSize,
} from "./projectPicker.logic";
import {
  ProjectScopeRowActions,
  ProjectScopeRowIcon,
  type ProjectScopeActionHandlers,
  type ProjectScopeItem,
} from "./ProjectScopeRow";

const NO_ACTIVITY: ReadonlyMap<string, ProjectPickerActivity> = new Map();

// Row heights in px, matching the row classes below; they size the list so it keeps its height
// while a query narrows it.
const ROW_PX = { mouse: 42, touch: 48 } as const;
const ROW_CLASS = { mouse: "h-10.5", touch: "h-12" } as const;

// Keeps focus in the search field, so the keyboard keeps driving the grid.
const keepInputFocus = (event: { preventDefault: () => void }) => event.preventDefault();

interface StageProps {
  readonly open: boolean;
  readonly size: ProjectPickerSize;
  readonly touch: boolean;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  readonly tiles: ReadonlyArray<SidebarProjectSnapshot>;
  readonly list: ReadonlyArray<SidebarProjectSnapshot>;
  readonly totalCount: number;
  readonly activity: ReadonlyMap<string, ProjectPickerActivity> | null;
  readonly nowMs: number;
  readonly allItem: ProjectScopeItem;
  readonly addItem: ProjectScopeItem;
  readonly itemByKey: ReadonlyMap<string, ProjectScopeItem>;
  readonly projectScopeKeys: ReadonlyArray<string>;
  readonly selectSeveral: boolean;
  readonly onSelectSeveralChange: (on: boolean) => void;
  readonly onAddProject: () => void;
  readonly onClose: () => void;
  readonly actions: ProjectScopeActionHandlers;
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
}

/**
 * The project picker as a centred sheet: the most used projects as big tiles, every other one
 * in an A-to-Z grid, all on one screen. While driving it takes the whole browser.
 */
export function ProjectPickerStage(props: StageProps) {
  const gt = useGT();
  const { size, touch, tiles, list } = props;
  const activity = props.activity ?? NO_ACTIVITY;
  // The project whose touch action tray is open.
  const [trayKey, setTrayKey] = useState<string | null>(null);
  // Base UI keeps the closed sheet mounted, so a tray left open would greet the next open.
  if (!props.open && trayKey !== null) setTrayKey(null);
  const searching = props.query.trim().length > 0;
  // Sized from the whole project list, so the sheet holds its size while a query narrows it.
  const unfilteredListCount = Math.max(0, props.totalCount - projectPickerTileCount(size));
  const columns = projectPickerListColumns(size, unfilteredListCount);
  const density = touch ? "touch" : "mouse";
  // A fourth column in the car's card leaves no room for each row's tray button.
  const showTrayButton = !(columns === 4 && size === "compact");
  const rows = arrangeInColumns(list, columns);
  const listBasisPx = Math.ceil(unfilteredListCount / columns) * ROW_PX[density];
  const scoped = (key: string) => props.projectScopeKeys.includes(key);

  const rowClass = cn(
    "grid gap-x-3 py-0.5",
    columns === 4 ? "grid-cols-4" : "grid-cols-3",
    size === "compact" ? "max-h-12 min-h-10 flex-1 basis-0" : ROW_CLASS[density],
  );
  const itemProps = {
    touch,
    activity,
    nowMs: props.nowMs,
    itemByKey: props.itemByKey,
    actions: props.actions,
    trayKey,
    onTrayChange: setTrayKey,
  };

  const listRows = rows.map((row) => (
    <ComboboxPrimitive.Row key={row[0]!.projectKey} className={rowClass}>
      {row.map((project) => (
        <ProjectPickerCell
          key={project.projectKey}
          project={project}
          isSelected={scoped(project.projectKey)}
          showTrayButton={showTrayButton}
          showEnvironment={props.showProjectEnvironments}
          primaryEnvironmentId={props.primaryEnvironmentId}
          environmentMachineById={props.environmentMachineById}
          {...itemProps}
        />
      ))}
    </ComboboxPrimitive.Row>
  ));

  return (
    <ComboboxSheetPopup
      className={size === "full" ? "w-full max-w-296" : "size-full"}
      aria-label={gt`Projects`}
      finalFocus={(closeType) => closeType === "keyboard"}
    >
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_minmax(0,1fr)_auto]">
        <ComboboxSearchInput
          variant="sheet"
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={props.query}
          onKeyDown={props.onSearchKeyDown}
          onChange={(event) => props.onQueryChange(event.target.value)}
        />
        <ComboboxGridList aria-multiselectable className="contents">
          <div className="flex items-center gap-2 border-b border-border/70 pe-3 ps-2">
            {/* A row of its own, so Up from the tiles lands on it; hidden while searching, as in the dropdown. */}
            {searching ? null : (
              <ComboboxPrimitive.Row className="flex items-center gap-2">
                <ComboboxPrimitive.Item
                  value={props.allItem}
                  aria-selected={props.projectScopeKeys.length === 0}
                  data-selected={undefined}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-lg border border-border px-3 text-sm outline-none hover:bg-foreground/[0.06] data-highlighted:ring-2 data-highlighted:ring-ring data-highlighted:ring-inset",
                    touch ? "h-12 text-base" : "h-9",
                    props.projectScopeKeys.length === 0 && "border-primary bg-primary/10",
                  )}
                >
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  {props.allItem.label}
                </ComboboxPrimitive.Item>
                {/* An item, not a button, so the arrow keys reach it as they reach "Add project" in the dropdown. */}
                <ComboboxPrimitive.Item
                  value={props.addItem}
                  title={props.addItem.label}
                  aria-label={props.addItem.label}
                  className={cn(
                    "grid shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground data-highlighted:ring-2 data-highlighted:ring-ring data-highlighted:ring-inset",
                    touch ? "size-12" : "size-9",
                  )}
                >
                  <FolderPlusIcon className={touch ? "size-5" : "size-4"} />
                </ComboboxPrimitive.Item>
              </ComboboxPrimitive.Row>
            )}
            {searching ? (
              // The dropdown hides "Add project" from a search; the stage keeps it for the pointer.
              <Button
                variant="ghost-muted"
                size={touch ? "icon-xl" : "icon"}
                title={props.addItem.label}
                aria-label={props.addItem.label}
                onMouseDown={keepInputFocus}
                onClick={props.onAddProject}
              >
                <FolderPlusIcon />
              </Button>
            ) : null}
            {touch ? (
              <>
                <Button
                  variant={props.selectSeveral ? "default" : "outline"}
                  size="xl"
                  aria-pressed={props.selectSeveral}
                  onMouseDown={keepInputFocus}
                  onClick={() => props.onSelectSeveralChange(!props.selectSeveral)}
                >
                  <ListChecksIcon />
                  <T>Select several</T>
                </Button>
                <Button
                  variant="outline"
                  size="icon-xl"
                  aria-label={gt`Close`}
                  onMouseDown={keepInputFocus}
                  onClick={props.onClose}
                >
                  <XIcon />
                </Button>
              </>
            ) : (
              <Kbd variant="outline">esc</Kbd>
            )}
          </div>
          <div
            className={cn(
              "col-span-2 flex min-h-0 flex-col",
              size === "compact" ? "gap-2 px-3 pt-2.5 pb-3" : "gap-3 px-5 pt-4 pb-5",
            )}
          >
            <SectionLabel
              hint={
                searching
                  ? gt`${{ shown: tiles.length + list.length }} of ${{ total: props.totalCount }} projects`
                  : touch && size === "compact"
                    ? null
                    : gt`chats in the last 14 days, pinned first`
              }
            >
              {searching ? <T>Best matches</T> : <T>Most used</T>}
            </SectionLabel>
            <ComboboxPrimitive.Row
              className={cn("grid gap-3", size === "full" ? "grid-cols-6" : "grid-cols-4")}
            >
              {tiles.length === 0 ? (
                <div
                  className={cn(
                    "col-span-full grid place-items-center text-muted-foreground",
                    tileHeightClass(size, touch),
                  )}
                >
                  <T>No matching projects.</T>
                </div>
              ) : (
                tiles.map((project) => (
                  <ProjectPickerTile
                    key={project.projectKey}
                    project={project}
                    size={size}
                    isSelected={scoped(project.projectKey)}
                    {...itemProps}
                  />
                ))
              )}
            </ComboboxPrimitive.Row>
            {list.length > 0 ? (
              <SectionLabel hint={searching ? null : gt`A to Z`}>
                {searching ? <T>More matches</T> : <T>All other projects</T>}
              </SectionLabel>
            ) : null}
            {size === "compact" ? (
              // The car's card has no room to spare: rows share the height left, 40 to 48px each.
              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{listRows}</div>
            ) : (
              <ScrollArea
                className="min-h-0 shrink"
                style={{ flexBasis: listBasisPx }}
                scrollFade
                observeContent
              >
                {listRows}
              </ScrollArea>
            )}
          </div>
        </ComboboxGridList>
        {touch ? null : <KeyboardLegend actions={props.actions} />}
      </div>
    </ComboboxSheetPopup>
  );
}

function tileHeightClass(size: ProjectPickerSize, touch: boolean): string {
  if (size === "compact") return "h-34";
  return touch ? "h-38" : "h-44";
}

function SectionLabel(props: { hint: string | null; children: ReactNode }) {
  return (
    <div className="flex shrink-0 items-baseline gap-2.5 px-0.5 text-xs">
      <span className="font-semibold text-muted-foreground uppercase tracking-wide">
        {props.children}
      </span>
      {props.hint ? <span className="text-muted-foreground/70">{props.hint}</span> : null}
    </div>
  );
}

interface ItemSharedProps {
  readonly project: SidebarProjectSnapshot;
  readonly isSelected: boolean;
  readonly touch: boolean;
  readonly activity: ReadonlyMap<string, ProjectPickerActivity>;
  readonly nowMs: number;
  readonly itemByKey: ReadonlyMap<string, ProjectScopeItem>;
  readonly actions: ProjectScopeActionHandlers;
  readonly trayKey: string | null;
  readonly onTrayChange: (key: string | null) => void;
}

// Shared by tiles and cells: the scoped project gets the primary border, the keyboard or
// pointer highlight a ring (mouse only; the car has no hover to follow).
function itemStateClass(touch: boolean) {
  return cn(
    "relative cursor-pointer outline-none data-[scoped]:border-primary data-[scoped]:bg-primary/12",
    !touch &&
      "hover:bg-foreground/[0.06] data-highlighted:ring-2 data-highlighted:ring-ring data-highlighted:ring-inset",
  );
}

function ProjectPickerTile(props: ItemSharedProps & { readonly size: ProjectPickerSize }) {
  const gt = useGT();
  const m = useMessages();
  const { project, touch, actions } = props;
  const stats = projectPickerActivity(props.activity, project.projectKey);
  const time =
    stats.lastChatAt === null
      ? null
      : formatRelativeElapsed(Math.max(0, props.nowMs - stats.lastChatAt), m).label;
  const summary =
    stats.recentChats > 0 && time !== null
      ? gt`${plural({ count: stats.recentChats }, { one: part`${{ count: stats.recentChats }} chat`, other: part`${{ count: stats.recentChats }} chats` })} · ${{ time }}`
      : time !== null
        ? gt`Last chat ${{ time }}`
        : gt`No chats yet`;
  return (
    <ComboboxPrimitive.Item
      value={props.itemByKey.get(project.projectKey)}
      aria-selected={props.isSelected}
      data-selected={undefined}
      data-scoped={props.isSelected || undefined}
      className={cn(
        "flex min-w-0 flex-col items-center justify-center gap-1 rounded-xl border border-border/80 bg-foreground/[0.03] px-3 text-center",
        tileHeightClass(props.size, touch),
        itemStateClass(touch),
      )}
      onContextMenu={(event) => actions.openSettings(event, project)}
    >
      {/* With a mouse the pin button marks a pinned project; touch hides the buttons. */}
      {touch && project.pinned ? (
        <PinIcon aria-hidden className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
      ) : null}
      <span className="mb-1.5">
        <ProjectScopeRowIcon isSelected={props.isSelected} size="lg">
          <ProjectFavicon
            project={project}
            fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
            className={cn(
              "rounded-xl",
              props.size === "compact" ? "size-12" : touch ? "size-14" : "size-16",
            )}
          />
        </ProjectScopeRowIcon>
      </span>
      <span className="w-full truncate font-semibold text-base text-foreground touch:text-lg">
        {project.displayName}
      </span>
      <span className="w-full truncate text-muted-foreground text-xs touch:text-sm">{summary}</span>
      {stats.workingChats > 0 ? (
        <span className="flex items-center gap-1 text-primary text-xs touch:text-sm">
          <span aria-hidden className="size-1.5 rounded-full bg-primary" />
          {gt`${{ count: stats.workingChats }} working`}
        </span>
      ) : null}
      {touch ? (
        <TrayButton {...props} className="absolute top-1 right-1" />
      ) : (
        <span className="absolute top-1.5 right-1.5 flex">
          <ProjectScopeRowActions project={project} actions={actions} />
        </span>
      )}
      {touch && props.trayKey === project.projectKey ? (
        <ActionTray {...props} layout="tile" />
      ) : null}
    </ComboboxPrimitive.Item>
  );
}

function ProjectPickerCell(
  props: ItemSharedProps & {
    readonly showTrayButton: boolean;
    readonly showEnvironment: boolean;
    readonly primaryEnvironmentId: EnvironmentId | null;
    readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  },
) {
  const m = useMessages();
  const { project, touch, actions } = props;
  const stats = projectPickerActivity(props.activity, project.projectKey);
  const time =
    stats.lastChatAt === null
      ? null
      : formatRelativeElapsed(Math.max(0, props.nowMs - stats.lastChatAt), m).value;
  return (
    <ComboboxPrimitive.Item
      value={props.itemByKey.get(project.projectKey)}
      aria-selected={props.isSelected}
      data-selected={undefined}
      data-scoped={props.isSelected || undefined}
      className={cn(
        "flex min-w-0 items-center gap-2.5 rounded-lg border border-transparent px-2",
        itemStateClass(touch),
      )}
      onContextMenu={(event) => {
        // Rows too narrow for the tray button open the tray on a long press instead.
        if (touch && !props.showTrayButton) {
          event.preventDefault();
          event.stopPropagation();
          props.onTrayChange(project.projectKey);
          return;
        }
        actions.openSettings(event, project);
      }}
    >
      <ProjectScopeRowIcon isSelected={props.isSelected}>
        <ProjectFavicon
          project={project}
          fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
          className={touch ? "size-6" : "size-5"}
        />
      </ProjectScopeRowIcon>
      <span className="min-w-0 flex-1 truncate text-sm text-foreground/90 touch:text-base">
        {project.displayName}
      </span>
      {props.showEnvironment ? (
        <ProjectEnvironmentBadge
          group={project}
          primaryEnvironmentId={props.primaryEnvironmentId}
          machineByEnvironmentId={props.environmentMachineById}
        />
      ) : null}
      {touch ? (
        props.showTrayButton ? (
          <TrayButton {...props} />
        ) : null
      ) : (
        <>
          <span className="flex shrink-0 items-center gap-1 text-muted-foreground/80 text-xs in-data-highlighted:hidden">
            {time}
            {project.pinned ? <PinIcon aria-hidden className="size-3" /> : null}
          </span>
          <span className="hidden in-data-highlighted:flex">
            <ProjectScopeRowActions project={project} actions={actions} />
          </span>
        </>
      )}
      {touch && props.trayKey === project.projectKey ? (
        <ActionTray {...props} layout="row" />
      ) : null}
    </ComboboxPrimitive.Item>
  );
}

// Buttons inside an item act on the project without picking it.
const actionButtonEvents = (run: () => void) => ({
  onPointerDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onMouseDown: keepInputFocus,
  onClick: (event: { preventDefault: () => void; stopPropagation: () => void }) => {
    event.preventDefault();
    event.stopPropagation();
    run();
  },
});

function TrayButton(props: ItemSharedProps & { readonly className?: string }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="icon-lg"
      className={cn("shrink-0", props.className)}
      aria-label={gt`Actions for ${{ project: props.project.displayName }}`}
      {...actionButtonEvents(() => props.onTrayChange(props.project.projectKey))}
    >
      <EllipsisIcon />
    </Button>
  );
}

/** The car's stand-in for hover actions: pin, settings and archive over the tapped project. */
function ActionTray(props: ItemSharedProps & { readonly layout: "tile" | "row" }) {
  const gt = useGT();
  const { project, actions } = props;
  const canPin = actions.canPin(project);
  const close = () => props.onTrayChange(null);
  const labelled = props.layout === "tile";
  return (
    <div
      className={cn(
        "absolute inset-0 z-10 flex items-center justify-center rounded-[inherit] bg-popover",
        labelled ? "flex-col gap-1.5 p-2" : "gap-1 px-1",
      )}
      {...actionButtonEvents(close)}
    >
      {canPin ? (
        <Button
          variant="outline"
          size={labelled ? "lg" : "icon-lg"}
          className={labelled ? "w-full" : undefined}
          aria-label={
            project.pinned
              ? gt`Unpin ${{ name: project.displayName }}`
              : gt`Pin ${{ name: project.displayName }}`
          }
          {...actionButtonEvents(() => {
            actions.togglePin(project);
            close();
          })}
        >
          {project.pinned ? <PinOffIcon /> : <PinIcon />}
          {labelled ? project.pinned ? <T>Unpin</T> : <T>Pin</T> : null}
        </Button>
      ) : null}
      <Button
        variant="outline"
        size={labelled ? "lg" : "icon-lg"}
        className={labelled ? "w-full" : undefined}
        aria-label={gt`Project settings for ${{ project: project.displayName }}`}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={keepInputFocus}
        onClick={(event) => actions.openSettings(event, project)}
      >
        <SettingsIcon />
        {labelled ? <T>Settings</T> : null}
      </Button>
      {canPin ? (
        <Button
          variant="outline"
          size={labelled ? "lg" : "icon-lg"}
          className={labelled ? "w-full" : undefined}
          aria-label={gt`Archive ${{ name: project.displayName }}`}
          {...actionButtonEvents(() => {
            actions.archive(project);
            close();
          })}
        >
          <ArchiveIcon />
          {labelled ? <T>Archive</T> : null}
        </Button>
      ) : null}
    </div>
  );
}

function KeyboardLegend(props: { actions: ProjectScopeActionHandlers }) {
  return (
    <div className="col-span-2 flex flex-wrap items-center gap-x-5 gap-y-1.5 border-t border-border/70 px-5 py-2.5 text-muted-foreground text-xs">
      <LegendEntry keys={["←", "↑", "↓", "→"]}>
        <T>move</T>
      </LegendEntry>
      <LegendEntry keys={["↵"]}>
        <T>open</T>
      </LegendEntry>
      <LegendEntry keys={["⇧", "↵"]}>
        <T>add to selection</T>
      </LegendEntry>
      {props.actions.pinShortcutLabel ? (
        <LegendEntry keys={[props.actions.pinShortcutLabel]}>
          <T>pin</T>
        </LegendEntry>
      ) : null}
      {props.actions.archiveShortcutLabel ? (
        <LegendEntry keys={[props.actions.archiveShortcutLabel]}>
          <T>archive</T>
        </LegendEntry>
      ) : null}
      <LegendEntry keys={["⇧", "F10"]}>
        <T>settings</T>
      </LegendEntry>
      <LegendEntry keys={["esc"]}>
        <T>close</T>
      </LegendEntry>
    </div>
  );
}

function LegendEntry(props: { keys: ReadonlyArray<string>; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="flex gap-0.5">
        {props.keys.map((key) => (
          <Kbd key={key} variant="outline">
            {key}
          </Kbd>
        ))}
      </span>
      {props.children}
    </span>
  );
}
