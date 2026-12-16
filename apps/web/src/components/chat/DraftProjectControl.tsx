import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { resolveEnvironmentMachineKind, type ScopedProjectRef } from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  groupIconFallbacks,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { FolderIcon, FolderPlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useClientSettings } from "~/hooks/useSettings";
import { shortcutLabelForCommand } from "~/keybindings";
import { moveDraftToProject } from "~/lib/moveDraftToProject";
import {
  buildSidebarProjectPickerEntries,
  projectGroupsSpanEnvironments,
  type SidebarProjectPickerEntry,
} from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { textDirection } from "~/textDirection";
import { useSortedProjectGroups } from "../CommandPaletteLookups";
import { ComposerContextLabel } from "../ComposerContextLabel";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { InlineButton } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "../ui/tooltip";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { ComposerControl } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { DraftProjectName } from "./DraftProjectName";

const ADD_PROJECT_VALUE = "add-project";
const NO_PROJECT_VALUE = "no-project";

const EMPTY_STRING_LIST: readonly string[] = [];
const EMPTY_PICKER_ENTRY_MAP: ReadonlyMap<string, SidebarProjectPickerEntry> = new Map();

function identityKey(value: string) {
  return value;
}

/** Which project a draft targets, and the actions that move it, shared by the headline and the composer chip. */
export function useDraftProjectTarget({
  draftId,
  activeProjectRef,
  activeProjectTitle,
}: {
  readonly draftId: DraftId | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectTitle: string | null;
}) {
  const projects = useProjects();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const openAddProject = () => openCommandPalette({ open: "add-project", draftId });
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const openProjectDraft = useNewThreadHandler();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectGroups = useSortedProjectGroups(environmentLabelById);
  const pickableGroups = pickableProjectGroups(projectGroups);
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const environmentMachineById = new Map(
    environments.map(
      (environment) =>
        [
          environment.environmentId,
          resolveEnvironmentMachineKind(environment.serverConfig),
        ] as const,
    ),
  );
  const activeProjectGroup =
    activeProjectRef === null
      ? null
      : (projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (projectRef) => scopedProjectKey(projectRef) === scopedProjectKey(activeProjectRef),
          ),
        ) ?? null);
  const activeProject =
    activeProjectRef === null
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === activeProjectRef.environmentId &&
            project.id === activeProjectRef.projectId,
        ) ?? null);
  const resolvedProjectTitle = activeProject
    ? resolveProjectDisplayTitle(activeProject, projects, projectGroupingSettings)
    : activeProjectTitle;
  const scratchTargetEnvironmentId = scratchEnvironmentId(activeProjectRef?.environmentId ?? null);
  const scratchWorkspaceRoot = scratchWorkspaceRootFor(scratchTargetEnvironmentId);
  const isScratchDraft =
    activeProject !== null &&
    isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId));
  const canChooseProject = pickableGroups.some((group) =>
    group.memberProjects.some(isPickableProjectMember),
  );

  // The picker can change the draft's target while the no-project home is
  // still being opened; a stale continuation must not retarget it again. Picking
  // a project clears the pending request, and the draft session is compared
  // against the store when the scratch project arrives.
  const pendingScratchRef = useRef<symbol | null>(null);
  const draftTargetKey = () => {
    const session = draftId ? useComposerDraftStore.getState().getDraftSession(draftId) : null;
    return session
      ? `${session.environmentId}:${session.projectId}:${session.logicalProjectKey}`
      : null;
  };
  const selectProject = (project: (typeof projects)[number]) => {
    if (!draftId) {
      return;
    }
    pendingScratchRef.current = null;
    if (!moveDraftToProject(draftId, project)) {
      const projectRef = scopeProjectRef(project.environmentId, project.id);
      const group = useComposerDraftStore.getState().getDraftSession(draftId)?.group;
      return group ? openProjectDraft(projectRef, { group }) : openProjectDraft(projectRef);
    }
  };
  const startScratch = async (): Promise<boolean> => {
    if (scratchTargetEnvironmentId === null || isScratchDraft) {
      return false;
    }
    const request = Symbol("scratch");
    pendingScratchRef.current = request;
    const requestedTarget = draftTargetKey();
    const project = await openScratchProject(scratchTargetEnvironmentId);
    if (!project || pendingScratchRef.current !== request || draftTargetKey() !== requestedTarget) {
      return false;
    }
    pendingScratchRef.current = null;
    await selectProject(project);
    return true;
  };
  const startScratchAndFocus = () =>
    void startScratch().then((started) => {
      if (started) {
        document.querySelector<HTMLElement>("[data-draft-project-trigger]")?.focus();
      }
    });

  return {
    environments,
    activeProject,
    resolvedProjectTitle,
    isScratchDraft,
    canChooseProject,
    hasResolvedProject: activeProjectTitle !== null,
    keybindings,
    openAddProject,
    pickerProps: {
      pickableGroups,
      activeProjectRef,
      activeProjectGroup,
      resolvedProjectTitle,
      isScratchDraft,
      showProjectEnvironments,
      primaryEnvironmentId,
      environmentMachineById,
      keybindings,
      scratchWorkspaceRootFor,
      onSelectProject: selectProject,
      onOpenAddProject: openAddProject,
      // Offered only where a no-project home exists on this machine.
      onStartScratch: scratchWorkspaceRoot === null ? null : startScratchAndFocus,
    },
  };
}

type DraftProjectPickerProps = ReturnType<typeof useDraftProjectTarget>["pickerProps"] & {
  /** `headline` sits inline in the hero sentence; `composer` is a chip in the composer's context row. */
  readonly variant: "headline" | "composer";
};

/** The draft's project chip, first in the composer's context row. */
export function DraftProjectControl({
  draftId,
  activeProjectRef,
  activeProjectTitle,
}: {
  readonly draftId: DraftId;
  readonly activeProjectRef: ScopedProjectRef;
  readonly activeProjectTitle: string | null;
}) {
  const target = useDraftProjectTarget({ draftId, activeProjectRef, activeProjectTitle });
  if (!target.canChooseProject) return null;
  return <DraftProjectPicker {...target.pickerProps} variant="composer" />;
}

export function DraftProjectPicker({
  pickableGroups,
  activeProjectRef,
  activeProjectGroup,
  resolvedProjectTitle,
  isScratchDraft,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  scratchWorkspaceRootFor,
  onSelectProject,
  onOpenAddProject,
  onStartScratch,
  variant,
}: DraftProjectPickerProps) {
  const gt = useGT();
  const composerMenuProps = useComposerMenuProps();
  const activeProjectKey = activeProjectGroup?.projectKey ?? "";
  const triggerLabel = isScratchDraft
    ? gt`No project`
    : (resolvedProjectTitle ?? gt`Choose a project`);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = pickerOpen || popupMounted;
  const [pickerQuery, setPickerQuery] = useState("");
  const baseFilter = ComboboxPrimitive.useFilter();
  const combobox = useVirtualizedCombobox();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const offersNoProject = onStartScratch !== null;

  const projectPickerEntries = hasPopupContent
    ? buildSidebarProjectPickerEntries({
        groups: pickableGroups,
        preferredProjectRef: activeProjectRef,
      })
    : [];
  const projectEntryByKey: ReadonlyMap<string, SidebarProjectPickerEntry> = hasPopupContent
    ? new Map(projectPickerEntries.map((entry) => [entry.group.projectKey, entry] as const))
    : EMPTY_PICKER_ENTRY_MAP;
  const menuEntries = hasPopupContent
    ? projectPickerEntries.filter(
        ({ targetProject }) =>
          !isScratchProject(targetProject, scratchWorkspaceRootFor(targetProject.environmentId)),
      )
    : [];
  const selectedKey = isScratchDraft
    ? offersNoProject
      ? NO_PROJECT_VALUE
      : null
    : activeProjectKey.length > 0
      ? activeProjectKey
      : null;
  // The active project always leads buildSidebarProjectPickerEntries, so seeding it while closed
  // lets Base UI resolve selectedIndex before open without building every picker entry.
  const baseKeys: readonly string[] = hasPopupContent
    ? [
        ...(offersNoProject ? [NO_PROJECT_VALUE] : []),
        ...menuEntries.map(({ group }) => group.projectKey),
        ADD_PROJECT_VALUE,
      ]
    : selectedKey !== null
      ? [selectedKey]
      : EMPTY_STRING_LIST;

  // Pinning from a row keeps rows in place while the picker is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);

  const labelForKey = (key: string) =>
    key === ADD_PROJECT_VALUE
      ? gt`Add project`
      : key === NO_PROJECT_VALUE
        ? gt`No project`
        : (projectEntryByKey.get(key)?.group.displayName ?? key);
  const pickerSearch = hasPopupContent ? pickerQuery.trim().normalize("NFC") : "";
  const filteredKeys =
    !hasPopupContent || pickerSearch.length === 0
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ADD_PROJECT_VALUE) return false;
          return baseFilter.contains(labelForKey(key).normalize("NFC"), pickerSearch);
        });
  const comboboxValue =
    selectedKey !== null && orderedKeys.includes(selectedKey) ? selectedKey : null;
  const initialSelectedIndex =
    hasPopupContent && comboboxValue !== null ? orderedKeys.indexOf(comboboxValue) : -1;
  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;
  const noProjectShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "chat.newWithoutProject")
    : null;

  const commitSelection = (key: string) => {
    setPickerOpen(false);
    setPickerQuery("");
    combobox.clearHighlight();
    if (key === ADD_PROJECT_VALUE) {
      onOpenAddProject();
      return;
    }
    if (key === NO_PROJECT_VALUE) {
      if (!isScratchDraft) onStartScratch?.();
      return;
    }
    const entry = projectEntryByKey.get(key);
    if (!entry || key === activeProjectKey) {
      return;
    }
    onSelectProject(entry.targetProject);
  };

  const listExtraData = {
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    pickableGroups,
  };

  const tooltipLabel = resolvedProjectTitle && !isScratchDraft ? resolvedProjectTitle : null;
  const trigger =
    variant === "composer" ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <ComboboxTrigger
              render={<ComposerControl size="xs" className="min-w-0 shrink" />}
              aria-label={gt`Project`}
              data-draft-project-trigger=""
              data-composer-context-control
            />
          }
        >
          {isScratchDraft || activeProjectGroup === null ? (
            <FolderIcon aria-hidden className="size-3" />
          ) : (
            <ProjectFavicon
              project={activeProjectGroup}
              fallbackProjects={groupIconFallbacks(
                activeProjectGroup.memberProjects,
                activeProjectGroup,
              )}
              className="size-3"
            />
          )}
          <ComposerContextLabel>
            <DraftProjectName value={triggerLabel} singleLine />
          </ComposerContextLabel>
        </TooltipTrigger>
        <TooltipPopup side="top" dir={tooltipLabel ? textDirection(tooltipLabel) : undefined}>
          {tooltipLabel ?? gt`Project`}
        </TooltipPopup>
      </Tooltip>
    ) : (
      <Tooltip>
        <TooltipTrigger
          render={
            <ComboboxTrigger
              render={<InlineButton tone="picker" />}
              // A combobox is named only by attributes, never by the project name inside it.
              aria-label={triggerLabel}
              data-draft-project-trigger=""
              className="pointer-events-auto min-w-0 max-w-full align-baseline"
            />
          }
        >
          <DraftProjectName value={triggerLabel} singleLine />
        </TooltipTrigger>
        {tooltipLabel ? (
          <TooltipPopup side="top" dir={textDirection(tooltipLabel)}>
            {tooltipLabel}
          </TooltipPopup>
        ) : null}
      </Tooltip>
    );

  return (
    <Combobox
      items={orderedKeys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={pickerOpen}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(pickerOpen, key, eventDetails);
      }}
      onOpenChange={(open) => {
        setPickerOpen(open);
        if (open) setPopupMounted(true);
        setPickerQuery("");
        if (!open) combobox.clearHighlight();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      value={comboboxValue}
      onValueChange={(key) => {
        if (!key) return;
        commitSelection(key);
      }}
    >
      {trigger}
      <ComboboxPopup
        {...(variant === "composer" ? composerMenuProps : {})}
        align={variant === "composer" ? "start" : "center"}
        className="w-72 overflow-hidden"
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={pickerQuery}
          onChange={(event) => setPickerQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            const highlighted = combobox.getHighlightedKey();
            const group = highlighted ? projectEntryByKey.get(highlighted)?.group : undefined;
            if (group && canPinProjectGroup(group) && isProjectPinShortcut(event, keybindings)) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(group);
            }
          }}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={pickerQuery}
          renderItem={(key, index) => {
            const label = labelForKey(key);
            const entry = projectEntryByKey.get(key);
            return (
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                value={key}
              >
                {key === ADD_PROJECT_VALUE ? (
                  <FolderPlusIcon className="size-4 shrink-0" />
                ) : key === NO_PROJECT_VALUE ? (
                  <FolderIcon className="size-4 shrink-0" />
                ) : entry ? (
                  <ProjectFavicon
                    project={entry.group}
                    fallbackProjects={groupIconFallbacks(entry.group.memberProjects, entry.group)}
                    className="size-4 shrink-0"
                    defer
                  />
                ) : null}
                <SharedTooltipTrigger
                  render={<span className="min-w-0 flex-1 text-sm" />}
                  label={label}
                >
                  <DraftProjectName value={label} />
                </SharedTooltipTrigger>
                {key === NO_PROJECT_VALUE && noProjectShortcutLabel ? (
                  <span aria-hidden className="shrink-0 text-muted-foreground text-xs">
                    {noProjectShortcutLabel}
                  </span>
                ) : null}
                {entry && canPinProjectGroup(entry.group) ? (
                  <ProjectPinButton
                    name={entry.group.displayName}
                    pinned={entry.group.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() => toggleProjectGroupPin(entry.group)}
                  />
                ) : null}
                {entry && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={entry.group}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
              </ComboboxItem>
            );
          }}
        />
      </ComboboxPopup>
    </Combobox>
  );
}
