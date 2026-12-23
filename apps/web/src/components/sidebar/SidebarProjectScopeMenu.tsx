import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type {
  ContextMenuSource,
  EnvironmentId,
  EnvironmentMachineKind,
  ResolvedKeybindingsConfig,
  SidebarProjectSection,
  SidebarProjectSectionsConfig,
} from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  LayoutDashboardIcon,
  ListFilterIcon,
  MoreHorizontalIcon,
  SettingsIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useReducer,
  useRef,
  useState,
} from "react";

import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { shortcutLabelForCommand } from "~/keybindings";
import { cn } from "~/lib/utils";
import { projectIconColorClassName } from "~/projectIconColors";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import {
  buildSidebarSectionTree,
  flattenSidebarSectionTree,
  type FlatSidebarSectionTreeRow,
  type SidebarSectionTreeNode,
} from "~/sidebarProjectSections";
import { textDirection } from "~/textDirection";
import { useUiStateStore } from "~/uiStateStore";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { SidebarEnvironmentFilter } from "./SidebarEnvironmentFilter";
import { sidebarSectionIndentPx } from "./SidebarProjectSectionHeader";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { ADD_PROJECT_SCOPE_ITEM_VALUE, reduceSidebarProjectScopeMenuState } from "../Sidebar.logic";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const ALL_PROJECTS_SCOPE_VALUE = "all";
const SECTION_SCOPE_ITEM_PREFIX = "__section__:";

const EMPTY_PROJECT_GROUP_MAP: ReadonlyMap<string, SidebarProjectSnapshot> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_SECTION_NODE_MAP: ReadonlyMap<
  string,
  SidebarSectionTreeNode<SidebarProjectSnapshot>
> = new Map();
const EMPTY_PROJECT_DEPTH_MAP: ReadonlyMap<string, number> = new Map();

function identityKey(value: string) {
  return value;
}

function ProjectScopeRowIcon(props: {
  readonly isSelected: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

export interface SidebarProjectScopeMenuProps {
  readonly environments: readonly { environmentId: EnvironmentId; label: string }[];
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onChangeEnvironmentFilter: (next: ReadonlySet<EnvironmentId>) => void;
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onOpenProjectCoordinatorHub?: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onOpenAddProject: () => void;
  readonly projectSectionsConfig?: SidebarProjectSectionsConfig;
  readonly getProjectSectionLookupKeys?: (
    projectGroup: SidebarProjectSnapshot,
  ) => readonly string[];
  readonly onCreateSection?: () => void;
  readonly onCreateSubSection?: (section: SidebarProjectSection) => void;
  readonly onSectionContextMenu?: (
    section: SidebarProjectSection,
    position: { x: number; y: number },
    source: ContextMenuSource,
    onBeforeOpenDialog?: () => void,
  ) => void;
  readonly onProjectContextMenu?: (
    projectGroup: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
    onBeforeOpenDialog?: () => void,
  ) => void;
}

/**
 * Isolated sidebar project scope dropdown. Keeps transient open/search state and virtualized
 * list work out of `Sidebar` so opening or filtering never re-renders thread rows.
 */
export function SidebarProjectScopeMenu({
  environments,
  excludedEnvironmentIds,
  onChangeEnvironmentFilter,
  scopeGroups,
  scopedProjectGroups,
  projectScopeKeys,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenProjectSettings,
  onOpenProjectCoordinatorHub,
  onOpenAddProject,
  projectSectionsConfig,
  getProjectSectionLookupKeys,
  onCreateSection,
  onCreateSubSection,
  onSectionContextMenu,
  onProjectContextMenu,
}: SidebarProjectScopeMenuProps) {
  const gt = useGT();
  const selected = environments.filter(
    (environment) => !excludedEnvironmentIds.has(environment.environmentId),
  );
  const filtered = selected.length < environments.length;
  const showEnvironmentFilter = environments.length > 1 || filtered;
  const environmentLabel = !filtered
    ? gt`All environments`
    : selected.length === 0
      ? gt`No environments`
      : selected.length === 1
        ? selected[0]!.label
        : gt`${plural(
            { count: selected.length },
            {
              one: part`${{ count: selected.length }} environments`,
              other: part`${{ count: selected.length }} environments`,
            },
          )}`;

  const projectLabel =
    scopedProjectGroups.length > 0
      ? gt`Projects: ${{ projects: scopedProjectGroups.map((project) => project.displayName).join(", ") }}`
      : gt`Projects`;
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = menuState.open || popupMounted;
  const baseFilter = ComboboxPrimitive.useFilter();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const combobox = useVirtualizedCombobox();
  const sidebarSectionExpandedById = useUiStateStore((store) => store.sidebarSectionExpandedById);
  const setSidebarSectionExpanded = useUiStateStore((store) => store.setSidebarSectionExpanded);
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);

  const hasSections = (projectSectionsConfig?.sections.length ?? 0) > 0;

  // Keeping string keys available while closed lets Base UI track selectedIndex before open
  // without allocating row maps or search sets.
  const baseKeys: readonly string[] = [
    ADD_PROJECT_SCOPE_ITEM_VALUE,
    ALL_PROJECTS_SCOPE_VALUE,
    ...scopeGroups.map((project) => project.projectKey),
  ];
  const projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot> = hasPopupContent
    ? new Map(scopeGroups.map((project) => [project.projectKey, project] as const))
    : EMPTY_PROJECT_GROUP_MAP;

  // Pinning from a row keeps rows in place while the menu is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);

  const projectScopeKeySet: ReadonlySet<string> = hasPopupContent
    ? new Set(projectScopeKeys)
    : EMPTY_STRING_SET;

  const normalizedQuery = hasPopupContent ? menuState.query.trim().normalize("NFC") : "";

  const sectionTreeRows: readonly FlatSidebarSectionTreeRow<SidebarProjectSnapshot>[] | null =
    hasPopupContent && hasSections && projectSectionsConfig
      ? flattenSidebarSectionTree(
          buildSidebarSectionTree({
            config: projectSectionsConfig,
            projects: orderedKeys.flatMap((key) => {
              const project = projectGroupByScopeKey.get(key);
              return project ? [project] : [];
            }),
            getProjectKeys: (project) =>
              getProjectSectionLookupKeys
                ? getProjectSectionLookupKeys(project)
                : [project.projectKey],
            expandedById: sidebarSectionExpandedById,
            searchQuery: normalizedQuery,
            matchesSearch: (text, query) => baseFilter.contains(text.normalize("NFC"), query),
            getProjectSearchText: (project) => project.displayName,
            hideEmptySections: filtered,
          }),
        )
      : null;

  const sectionNodeByItemKey: ReadonlyMap<
    string,
    SidebarSectionTreeNode<SidebarProjectSnapshot>
  > = sectionTreeRows !== null
    ? new Map(
        sectionTreeRows.flatMap((row) =>
          row.kind === "section"
            ? [[`${SECTION_SCOPE_ITEM_PREFIX}${row.node.section.id}`, row.node] as const]
            : [],
        ),
      )
    : EMPTY_SECTION_NODE_MAP;

  const projectDepthByKey: ReadonlyMap<string, number> =
    sectionTreeRows !== null
      ? new Map(
          sectionTreeRows.flatMap((row) =>
            row.kind === "project" ? [[row.project.projectKey, row.depth] as const] : [],
          ),
        )
      : EMPTY_PROJECT_DEPTH_MAP;

  const flatSectionKeys: readonly string[] | null =
    sectionTreeRows !== null
      ? sectionTreeRows.map((row) =>
          row.kind === "section"
            ? `${SECTION_SCOPE_ITEM_PREFIX}${row.node.section.id}`
            : row.project.projectKey,
        )
      : null;

  const allItemKeys: readonly string[] =
    flatSectionKeys !== null
      ? [
          ADD_PROJECT_SCOPE_ITEM_VALUE,
          ALL_PROJECTS_SCOPE_VALUE,
          ...flatSectionKeys,
          // Keep collapsed projects known to Base UI so selection resolution stays stable.
          ...orderedKeys.filter(
            (key) =>
              key !== ADD_PROJECT_SCOPE_ITEM_VALUE &&
              key !== ALL_PROJECTS_SCOPE_VALUE &&
              !flatSectionKeys.includes(key),
          ),
        ]
      : orderedKeys;

  const selectedKey =
    projectScopeKeys.length > 1
      ? null
      : (allItemKeys.find((key) => key === (projectScopeKeys[0] ?? ALL_PROJECTS_SCOPE_VALUE)) ??
        ALL_PROJECTS_SCOPE_VALUE);

  const filteredKeys: readonly string[] = !hasPopupContent
    ? allItemKeys
    : flatSectionKeys !== null
      ? normalizedQuery.length === 0
        ? [ADD_PROJECT_SCOPE_ITEM_VALUE, ALL_PROJECTS_SCOPE_VALUE, ...flatSectionKeys]
        : flatSectionKeys
      : normalizedQuery.length === 0
        ? orderedKeys
        : orderedKeys.filter((key) => {
            if (key === ALL_PROJECTS_SCOPE_VALUE || key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
              return false;
            }
            const project = projectGroupByScopeKey.get(key);
            return (
              project !== undefined &&
              baseFilter.contains(project.displayName.normalize("NFC"), normalizedQuery)
            );
          });

  const initialSelectedIndex =
    hasPopupContent && projectScopeKeys.length > 0
      ? filteredKeys.indexOf(projectScopeKeys[0]!)
      : -1;

  const labelForKey = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) return gt`Add project`;
    if (key === ALL_PROJECTS_SCOPE_VALUE) return gt`All projects`;
    const sectionNode = sectionNodeByItemKey.get(key);
    if (sectionNode) return sectionNode.section.name;
    return projectGroupByScopeKey.get(key)?.displayName ?? key;
  };

  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;

  const handleProjectSettings = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "project-settings-opened" });
    onOpenProjectSettings(projectGroup);
  };

  const handleProjectCoordinatorHub = (
    event: ReactMouseEvent<HTMLElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "open-changed", open: false });
    onOpenProjectCoordinatorHub?.(projectGroup);
  };

  const closePopupBeforeModal = () => {
    combobox.clearHighlight();
    dispatchMenu({ type: "open-changed", open: false });
  };

  const commitKeySelection = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
      dispatchMenu({ type: "open-changed", open: false });
      onOpenAddProject();
      return;
    }
    if (key === ALL_PROJECTS_SCOPE_VALUE) {
      onSetProjectScopeKeys([]);
    } else {
      onSetProjectScopeKeys([key]);
    }
  };

  const listExtraData = {
    projectScopeKeys,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    scopeGroups,
    projectSectionsConfig,
    sidebarSectionExpandedById,
  };

  return (
    <Combobox
      items={allItemKeys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) {
          suppressNextScopeChangeRef.current = false;
          setPopupMounted(true);
        }
        if (!open) combobox.clearHighlight();
        dispatchMenu({ type: "open-changed", open });
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(menuState.open, key, eventDetails);
      }}
      value={selectedKey}
      onValueChange={(key, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!key) return;
        const sectionNode = sectionNodeByItemKey.get(key);
        if (sectionNode) {
          eventDetails.cancel();
          if (normalizedQuery.length === 0 && !sectionNode.forcedExpandedBySearch) {
            setSidebarSectionExpanded(sectionNode.section.id, !sectionNode.expanded);
          }
          return;
        }
        if (
          key !== ADD_PROJECT_SCOPE_ITEM_VALUE &&
          key !== ALL_PROJECTS_SCOPE_VALUE &&
          eventDetails.event instanceof MouseEvent &&
          eventDetails.event.shiftKey
        ) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          onToggleProjectScopeKey(key);
          return;
        }
        commitKeySelection(key);
      }}
    >
      <ComboboxTrigger
        render={
          <SidebarHeaderIconButton
            tooltipSide="right"
            label={
              filtered
                ? gt`${{ projects: projectLabel }} · ${{ environments: environmentLabel }}`
                : projectLabel
            }
          />
        }
      >
        {scopedProjectGroups.length > 1 ? (
          <span className="flex shrink-0">
            {scopedProjectGroups.slice(0, 2).map((project, index) => (
              <span
                key={project.projectKey}
                className={
                  index === 0 ? "flex" : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                }
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-3.5"
                />
              </span>
            ))}
          </span>
        ) : scopedProjectGroups[0] ? (
          <span className="flex shrink-0">
            <ProjectFavicon
              project={scopedProjectGroups[0]}
              fallbackProjects={groupIconFallbacks(
                scopedProjectGroups[0].memberProjects,
                scopedProjectGroups[0],
              )}
              className="size-4"
            />
          </span>
        ) : (
          <ListFilterIcon className="size-4" />
        )}
        {filtered ? (
          <span
            aria-hidden
            className="absolute top-1 right-1 size-1.5 rounded-full bg-warning ring-2 ring-sidebar"
          />
        ) : null}
      </ComboboxTrigger>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        maxHeight={showEnvironmentFilter ? "available" : "default"}
        aria-label={gt`Projects`}
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <div className="flex shrink-0 items-center gap-1 pr-2">
          <div className="min-w-0 flex-1">
            <ComboboxSearchInput
              aria-label={gt`Search projects`}
              placeholder={gt`Search projects...`}
              value={menuState.query}
              onKeyDown={(event) => {
                if (
                  event.defaultPrevented ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229
                ) {
                  return;
                }
                const scopeKey = combobox.getHighlightedKey();
                const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
                // The thread pin shortcut pins the highlighted project here.
                if (
                  project &&
                  canPinProjectGroup(project) &&
                  isProjectPinShortcut(event, keybindings)
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  toggleProjectGroupPin(project);
                  return;
                }
                if (event.ctrlKey || event.altKey || event.metaKey) return;
                if (event.shiftKey && event.key === "Enter") {
                  if (!project) return;
                  event.preventDefault();
                  onToggleProjectScopeKey(project.projectKey);
                  return;
                }
                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
                  return;
                }
                if (project) handleProjectSettings(event, project);
              }}
              onChange={(event) => {
                dispatchMenu({
                  type: "query-changed",
                  query: event.target.value,
                });
              }}
            />
          </div>
          {onCreateSection ? (
            <div className="pt-1.5">
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`New section`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() => {
                      dispatchMenu({ type: "open-changed", open: false });
                      onCreateSection();
                    }}
                  />
                }
                label={gt`New section`}
              >
                <FolderPlusIcon aria-hidden />
              </SharedTooltipTrigger>
            </div>
          ) : null}
        </div>
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={menuState.query}
          aria-multiselectable
          aria-label={gt`Projects`}
          renderItem={(key, index) => {
            const label = labelForKey(key);
            if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
              return (
                <ComboboxItem
                  key={key}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  hideIndicator
                  value={key}
                >
                  <FolderPlusIcon className="size-4 shrink-0" />
                  <span dir="auto" className="min-w-0 truncate text-sm">
                    {label}
                  </span>
                  {/* Keeps "Add project" as tall as the project rows. */}
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                </ComboboxItem>
              );
            }
            const sectionNode = sectionNodeByItemKey.get(key);
            if (sectionNode) {
              const { section, depth, expanded, aggregate } = sectionNode;
              const indentPx = sidebarSectionIndentPx(depth);
              const iconColorClass = section.color
                ? projectIconColorClassName(section.color)
                : "text-muted-foreground";
              return (
                <ComboboxItem
                  key={key}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  aria-expanded={expanded}
                  hideIndicator
                  value={key}
                  data-selected={undefined}
                  data-scope-section-id={section.id}
                  onContextMenu={(event) => {
                    if (!onSectionContextMenu) return;
                    event.preventDefault();
                    event.stopPropagation();
                    onSectionContextMenu(
                      section,
                      { x: event.clientX, y: event.clientY },
                      contextMenuSourceOf(event),
                      closePopupBeforeModal,
                    );
                  }}
                >
                  <span
                    className="flex min-w-0 flex-1 items-center gap-1.5"
                    style={indentPx > 0 ? { paddingInlineStart: `${indentPx}px` } : undefined}
                  >
                    <ChevronDownIcon
                      aria-hidden
                      className={cn(
                        "size-3 shrink-0 text-muted-foreground transition-transform",
                        !expanded && "-rotate-90",
                      )}
                    />
                    {expanded ? (
                      <FolderOpenIcon
                        aria-hidden
                        className={cn("size-3.5 shrink-0", iconColorClass)}
                      />
                    ) : (
                      <FolderIcon aria-hidden className={cn("size-3.5 shrink-0", iconColorClass)} />
                    )}
                    <span
                      className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground"
                      dir={textDirection(section.name)}
                    >
                      {section.name}
                    </span>
                    {!expanded && aggregate.projectCount > 0 ? (
                      <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                        {aggregate.projectCount}
                      </span>
                    ) : null}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center">
                    {onCreateSubSection ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={gt`New sub-section in ${{ section: section.name }}`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          closePopupBeforeModal();
                          onCreateSubSection(section);
                        }}
                      >
                        <FolderPlusIcon className="size-3.5" />
                      </Button>
                    ) : null}
                    {onSectionContextMenu ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={gt`Section actions for ${{ section: section.name }}`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          const rect = event.currentTarget.getBoundingClientRect();
                          onSectionContextMenu(
                            section,
                            { x: rect.left, y: rect.bottom + 4 },
                            contextMenuSourceOf(event),
                            closePopupBeforeModal,
                          );
                        }}
                      >
                        <MoreHorizontalIcon className="size-3.5" />
                      </Button>
                    ) : null}
                  </span>
                </ComboboxItem>
              );
            }
            const project = projectGroupByScopeKey.get(key) ?? null;
            const projectDepth = project ? (projectDepthByKey.get(project.projectKey) ?? 0) : 0;
            const projectIndentPx = sidebarSectionIndentPx(projectDepth);
            const isSelected = project
              ? projectScopeKeySet.has(key)
              : projectScopeKeys.length === 0;
            return (
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                hideIndicator
                value={key}
                aria-selected={isSelected}
                // The icon badge marks selection; Base UI's single value would shade one row.
                data-selected={undefined}
                onContextMenu={(event) => {
                  if (!project) return;
                  if (onProjectContextMenu) {
                    event.preventDefault();
                    event.stopPropagation();
                    onProjectContextMenu(
                      project,
                      { x: event.clientX, y: event.clientY },
                      contextMenuSourceOf(event),
                      closePopupBeforeModal,
                    );
                    return;
                  }
                  handleProjectSettings(event, project);
                }}
              >
                <span
                  className="flex shrink-0 items-center"
                  style={
                    projectIndentPx > 0 ? { paddingInlineStart: `${projectIndentPx}px` } : undefined
                  }
                >
                  <ProjectScopeRowIcon isSelected={isSelected}>
                    {project ? (
                      <ProjectFavicon
                        project={project}
                        fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                        className="size-4 shrink-0"
                        defer
                      />
                    ) : (
                      <FolderIcon className="size-4 shrink-0" />
                    )}
                  </ProjectScopeRowIcon>
                </span>
                <span
                  className="min-w-0 truncate text-sm"
                  dir={project ? textDirection(label) : undefined}
                >
                  {label}
                </span>
                {project && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={project}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
                {project ? (
                  <ProjectRowActions
                    pin={
                      canPinProjectGroup(project) ? (
                        <ProjectPinButton
                          name={project.displayName}
                          pinned={project.pinned}
                          shortcutLabel={pinShortcutLabel}
                          onToggle={() => toggleProjectGroupPin(project)}
                        />
                      ) : null
                    }
                    settings={
                      <span className="flex items-center">
                        {onOpenProjectCoordinatorHub ? (
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            tabIndex={-1}
                            aria-hidden="true"
                            title={gt`Open Coordinator Hub for ${{ project: project.displayName }}`}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              handleProjectCoordinatorHub(event, project);
                            }}
                          >
                            <LayoutDashboardIcon className="size-3.5" />
                          </Button>
                        ) : null}
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          tabIndex={-1}
                          aria-hidden="true"
                          title={gt`Project settings for ${{ project: project.displayName }}`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            handleProjectSettings(event, project);
                          }}
                        >
                          <SettingsIcon className="size-3.5" />
                        </Button>
                      </span>
                    }
                  />
                ) : (
                  // Keeps "All projects" as tall as the project rows.
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                )}
              </ComboboxItem>
            );
          }}
        />
        {showEnvironmentFilter ? (
          <SidebarEnvironmentFilter
            label={environmentLabel}
            selectedCount={selected.length}
            environments={environments}
            excludedEnvironmentIds={excludedEnvironmentIds}
            machineByEnvironmentId={environmentMachineById}
            primaryEnvironmentId={primaryEnvironmentId}
            onChange={onChangeEnvironmentFilter}
          />
        ) : null}
      </ComboboxPopup>
    </Combobox>
  );
}
