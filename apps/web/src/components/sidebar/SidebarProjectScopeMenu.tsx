import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { CheckIcon, FolderIcon, SettingsIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useReducer,
  useRef,
  useState,
} from "react";

import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { shortcutLabelForCommand } from "~/keybindings";
import { usePrivacyModeEnabled } from "~/privacy/privacyMode";
import {
  buildProjectDisambiguatorMap,
  formatDisambiguatedProjectName,
  type SidebarProjectSnapshot,
} from "~/sidebarProjectGrouping";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectLabel } from "../ProjectLabel";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { reduceSidebarProjectScopeMenuState } from "../Sidebar.logic";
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
import { SidebarEnvironmentFilter } from "./SidebarEnvironmentFilter";
import { SidebarScopeTrigger } from "./SidebarChrome";

const ALL_PROJECTS_SCOPE_VALUE = "all";

const EMPTY_PROJECT_GROUP_MAP: ReadonlyMap<string, SidebarProjectSnapshot> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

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
  readonly showEnvironmentFilterIndicator?: boolean;
  readonly onChangeEnvironmentFilter: (next: ReadonlySet<EnvironmentId>) => void;
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly canPinProjectGroup: (projectGroup: SidebarProjectSnapshot) => boolean;
  readonly onToggleProjectGroupPin: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
}

/**
 * Isolated sidebar project scope dropdown. Keeps transient open/search state and virtualized
 * list work out of `Sidebar` so opening or filtering never re-renders thread rows.
 */
export function SidebarProjectScopeMenu({
  environments,
  excludedEnvironmentIds,
  showEnvironmentFilterIndicator,
  onChangeEnvironmentFilter,
  scopeGroups,
  scopedProjectGroups,
  projectScopeKeys,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  canPinProjectGroup,
  onToggleProjectGroupPin,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenProjectSettings,
}: SidebarProjectScopeMenuProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const privacyModeEnabled = usePrivacyModeEnabled();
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
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = menuState.open || popupMounted;
  const baseFilter = ComboboxPrimitive.useFilter();
  const combobox = useVirtualizedCombobox();
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);

  // Keeping string keys available while closed lets Base UI track selectedIndex before open
  // without allocating row maps or search sets.
  const baseKeys: readonly string[] = [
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

  const selectedKey =
    projectScopeKeys.length > 1
      ? null
      : (orderedKeys.find((key) => key === (projectScopeKeys[0] ?? ALL_PROJECTS_SCOPE_VALUE)) ??
        ALL_PROJECTS_SCOPE_VALUE);

  const initialSelectedIndex =
    hasPopupContent && projectScopeKeys.length > 0 ? orderedKeys.indexOf(projectScopeKeys[0]!) : -1;

  const normalizedQuery = hasPopupContent ? menuState.query.trim().normalize("NFC") : "";
  const filteredKeys: readonly string[] =
    !hasPopupContent || normalizedQuery.length === 0
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ALL_PROJECTS_SCOPE_VALUE) {
            return false;
          }
          const project = projectGroupByScopeKey.get(key);
          return (
            project !== undefined &&
            baseFilter.contains(project.displayName.normalize("NFC"), normalizedQuery)
          );
        });

  const disambiguators = buildProjectDisambiguatorMap(scopeGroups);
  const labelForKey = (key: string) => {
    if (key === ALL_PROJECTS_SCOPE_VALUE) return t("All projects");
    const project = projectGroupByScopeKey.get(key);
    return project ? formatDisambiguatedProjectName(project, disambiguators) : key;
  };

  const selectedProject = scopedProjectGroups.length === 1 ? scopedProjectGroups[0] : undefined;
  const disambiguatedScopedNames = scopedProjectGroups.map((project) =>
    formatDisambiguatedProjectName(project, disambiguators),
  );
  const scopedProjectNames = disambiguatedScopedNames.join(", ");
  const firstScopedProject = scopedProjectGroups[0];
  const triggerScopedLabel =
    scopedProjectGroups.length > 1 && firstScopedProject !== undefined
      ? t("{project} ({count})", {
          project: firstScopedProject.displayName,
          count: scopedProjectGroups.length,
        })
      : scopedProjectNames;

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

  const commitKeySelection = (key: string) => {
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
  };

  const projectAriaLabel =
    scopedProjectGroups.length > 0
      ? gt`Projects: ${{ projects: scopedProjectNames }}`
      : t("All projects");
  const showIndicator = showEnvironmentFilterIndicator ?? filtered;
  return (
    <Combobox
      items={orderedKeys}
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
        if (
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
          <SidebarScopeTrigger
            aria-label={
              showIndicator
                ? gt`${{ projects: projectAriaLabel }} · ${{ environments: environmentLabel }}`
                : projectAriaLabel
            }
            icon={
              selectedProject ? (
                <ProjectFavicon
                  project={selectedProject}
                  fallbackProjects={groupIconFallbacks(
                    selectedProject.memberProjects,
                    selectedProject,
                  )}
                  className="size-4 shrink-0"
                />
              ) : (
                <FolderIcon />
              )
            }
          >
            {selectedProject ? (
              <ProjectLabel
                name={formatDisambiguatedProjectName(selectedProject, disambiguators)}
                project={selectedProject}
              />
            ) : triggerScopedLabel ? (
              <span data-privacy="project">{triggerScopedLabel}</span>
            ) : (
              t("All projects")
            )}
            {showIndicator ? (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
            ) : null}
          </SidebarScopeTrigger>
        }
      />
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        maxHeight={showEnvironmentFilter ? "available" : "default"}
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={t("Search projects")}
          placeholder={t("Search projects...")}
          value={menuState.query}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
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
              onToggleProjectGroupPin(project);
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
        <ComboboxEmpty>{t("No matching projects.")}</ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={menuState.query}
          aria-multiselectable
          renderItem={(key, index) => {
            const label = labelForKey(key);
            const project = projectGroupByScopeKey.get(key) ?? null;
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
                  if (project) handleProjectSettings(event, project);
                }}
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
                <ProjectLabel
                  name={label}
                  project={project ?? undefined}
                  className="flex-1 text-sm"
                />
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
                          onToggle={() => onToggleProjectGroupPin(project)}
                        />
                      ) : null
                    }
                    settings={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={
                          privacyModeEnabled
                            ? undefined
                            : gt`Project settings for ${{ project: project.displayName }}`
                        }
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          handleProjectSettings(event, project);
                        }}
                      >
                        <SettingsIcon className="size-3.5" />
                      </Button>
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
