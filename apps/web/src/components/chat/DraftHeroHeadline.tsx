import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import type { DraftId } from "~/composerDraftStore";
import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import {
  AuthOrchestrationOperateScope,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { CheckIcon, FolderPlusIcon, ListTreeIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { shortcutLabelForCommand } from "~/keybindings";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { moveDraftToProject } from "~/lib/moveDraftToProject";
import { readNewThreadProject } from "~/lib/newThreadProject";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { useScratchProject } from "~/hooks/useScratchProject";
import { textDirection } from "~/textDirection";
import { useClientSettings } from "~/hooks/useSettings";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { useGT } from "gt-react";
import { seedDraftModelSelection } from "~/lib/seedDraftModelSelection";
import {
  deriveLogicalProjectKeyFromSettings,
  groupIconFallbacks,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  projectGroupsSpanEnvironments,
  type SidebarProjectPickerEntry,
} from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { resolveDraftProjectSelection } from "@t3tools/client-runtime/operations/create-workspace";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { ProjectLabel } from "../ProjectLabel";
import { useSortedProjectGroups } from "../CommandPaletteLookups";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "../ui/tooltip";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { DraftProjectName } from "./DraftProjectName";
import { DraftHeroProjectHeading } from "./DraftHeroProjectHeading";
import { TriageDraftHero } from "./TriageDraftHero";

const ADD_PROJECT_VALUE = "add-project";

const EMPTY_STRING_LIST: readonly string[] = [];
const EMPTY_PICKER_ENTRY_MAP: ReadonlyMap<string, SidebarProjectPickerEntry> = new Map();

function identityKey(value: string) {
  return value;
}

interface DraftHeroHeadlineProps {
  readonly draftId: DraftId | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectTitle: string | null;
}

export function DraftHeroHeadline({
  draftId,
  activeProjectRef,
  activeProjectTitle,
}: DraftHeroHeadlineProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const [beforeProject = "", afterProject = ""] = t("{project} to start").split("{project}");
  const projects = useProjects();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const permittedEnvironments = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const draftSession = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId) : null,
  );
  // A boolean, so typing in a draft does not re-render the hero.
  const isTriageDraftPrompt = useComposerDraftStore((store) =>
    draftId ? isTriagePrompt(store.getComposerDraft(draftId)?.prompt ?? "") : false,
  );
  const groupName = useComposerDraftStore((store) =>
    draftId ? (store.getDraftSession(draftId)?.group?.name ?? null) : null,
  );
  // A machine with Thread groups off starts the thread ungrouped, so the draft names no group.
  const sendsToGroup =
    environments.find((entry) => entry.environmentId === activeProjectRef?.environmentId)
      ?.serverConfig?.settings.threadGroupsEnabled === true;
  const openAddProject = () => openCommandPalette({ open: "add-project", draftId });
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const openProjectDraft = useNewThreadHandler();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = pickerOpen || popupMounted;
  const [pickerQuery, setPickerQuery] = useState("");
  const [pendingSelection, setPendingSelection] = useState<{
    environmentId: EnvironmentId;
    projectIds: readonly ProjectId[];
  } | null>(null);
  const [pendingGroupTitle, setPendingGroupTitle] = useState<string | null>(null);
  const baseFilter = ComboboxPrimitive.useFilter();
  const combobox = useVirtualizedCombobox();
  const suppressNextChangeRef = useRef(false);
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const closePicker = () => {
    setPickerOpen(false);
    setPickerQuery("");
    setPendingSelection(null);
    setPendingGroupTitle(null);
    combobox.clearHighlight();
  };

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const multiRepoEnvironmentIds = new Set<EnvironmentId>(
    environments
      .filter(
        (environment) =>
          environment.connection.phase === "connected" &&
          environment.serverConfig?.environment.capabilities.multiRepositoryWorkspaces === true &&
          permittedEnvironments.has(environment.environmentId),
      )
      .map((environment) => environment.environmentId),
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
  const projectPickerEntries = hasPopupContent
    ? buildSidebarProjectPickerEntries({
        groups: pickableGroups,
        preferredProjectRef: activeProjectRef,
        ...(pendingSelection ? { selectionEnvironmentId: pendingSelection.environmentId } : {}),
      })
    : [];
  const projectEntryByKey: ReadonlyMap<string, SidebarProjectPickerEntry> = hasPopupContent
    ? new Map(projectPickerEntries.map((entry) => [entry.group.projectKey, entry] as const))
    : EMPTY_PICKER_ENTRY_MAP;
  const activeProjectGroup =
    activeProjectRef === null
      ? null
      : (projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (projectRef) => scopedProjectKey(projectRef) === scopedProjectKey(activeProjectRef),
          ),
        ) ?? null);
  const activeProjectKey = activeProjectGroup?.projectKey ?? "";
  const isAdhocGroupDraft = (draftSession?.selectedProjectIds?.length ?? 0) >= 2;
  const effectiveProjectTitle =
    (isAdhocGroupDraft ? draftSession?.groupTitle : undefined) ?? activeProjectTitle;
  const hasResolvedProject = effectiveProjectTitle !== null;
  const canChooseProject = pickableGroups.some((group) =>
    group.memberProjects.some(isPickableProjectMember),
  );
  const shouldShowProjectMenu = canChooseProject;
  const menuEntries = hasPopupContent
    ? projectPickerEntries.filter(
        ({ targetProject }) =>
          !isScratchProject(targetProject, scratchWorkspaceRootFor(targetProject.environmentId)),
      )
    : [];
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
  const displayProjectTitle =
    (isAdhocGroupDraft ? draftSession?.groupTitle : undefined) ??
    resolvedProjectTitle ??
    activeProjectTitle;
  const scratchTargetEnvironmentId = scratchEnvironmentId(activeProjectRef?.environmentId ?? null);
  const scratchWorkspaceRoot = scratchWorkspaceRootFor(scratchTargetEnvironmentId);
  const isScratchDraft =
    activeProject !== null &&
    isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId));

  const selectedProjectIdsForDraft: readonly ProjectId[] =
    pendingSelection?.projectIds ??
    (isAdhocGroupDraft
      ? (draftSession?.selectedProjectIds ?? [])
      : activeProject && !isScratchDraft
        ? [activeProject.id]
        : []);
  const selectedEnvironmentId: EnvironmentId | null =
    pendingSelection?.environmentId ??
    (isAdhocGroupDraft
      ? (draftSession?.environmentId ?? activeProject?.environmentId ?? null)
      : activeProject && !isScratchDraft
        ? activeProject.environmentId
        : null);

  const selectedMember = (entry: (typeof menuEntries)[number]) =>
    entry.group.memberProjects.find(
      (member) =>
        member.environmentId === selectedEnvironmentId &&
        selectedProjectIdsForDraft.includes(member.id),
    );
  const canCombineEntry = ({ targetProject }: (typeof menuEntries)[number]) =>
    (selectedEnvironmentId === null || targetProject.environmentId === selectedEnvironmentId) &&
    multiRepoEnvironmentIds.has(targetProject.environmentId);

  // The active project always leads buildSidebarProjectPickerEntries, so seeding it while closed
  // lets Base UI resolve selectedIndex = 0 before open without building every picker entry.
  const baseKeys: readonly string[] = hasPopupContent
    ? [...menuEntries.map(({ group }) => group.projectKey), ADD_PROJECT_VALUE]
    : activeProjectKey.length > 0
      ? [activeProjectKey]
      : EMPTY_STRING_LIST;

  // Pinning from a row keeps rows in place while the picker is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);
  const pickerSearch = hasPopupContent ? pickerQuery.trim().normalize("NFC") : "";
  const filteredKeys =
    !hasPopupContent || pickerSearch.length === 0
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ADD_PROJECT_VALUE) return false;
          const entry = projectEntryByKey.get(key);
          return (
            entry !== undefined &&
            baseFilter.contains(entry.group.displayName.normalize("NFC"), pickerSearch)
          );
        });
  const labelForKey = (key: string) =>
    key === ADD_PROJECT_VALUE
      ? t("Add project")
      : (projectEntryByKey.get(key)?.group.displayName ?? key);
  const selectedKey = isAdhocGroupDraft
    ? null
    : activeProjectKey.length > 0 && orderedKeys.includes(activeProjectKey)
      ? activeProjectKey
      : null;
  const initialSelectedIndex =
    hasPopupContent && selectedKey !== null ? orderedKeys.indexOf(selectedKey) : -1;
  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;
  const listExtraData = {
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    pickableGroups,
    isAdhocGroupDraft,
    selectedEnvironmentId,
    selectedProjectIdsForDraft,
    multiRepoEnvironmentIds,
  };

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

  const applySelectedProjects = (nextProjects: readonly (typeof projects)[number][]) => {
    if (!draftId || nextProjects.length === 0) return;
    pendingScratchRef.current = null;
    const targetEnvironmentId = nextProjects[0]!.environmentId;
    const envProjects = projects.filter(
      (candidate) => candidate.environmentId === targetEnvironmentId,
    );
    const resolved = resolveDraftProjectSelection(nextProjects, envProjects);
    if (!resolved) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: t("Choose up to 16 repositories from one environment."),
        }),
      );
      return;
    }
    if (resolved.kind === "single" || resolved.kind === "existing-group") {
      const logicalKey = deriveLogicalProjectKeyFromSettings(
        resolved.project,
        projectGroupingSettings,
      );
      if (!composerDraftHasUserContent(getComposerDraft(draftId))) {
        void openProjectDraft(
          resolved.projectRef,
          resolved.kind === "existing-group" ? { envMode: "worktree" } : undefined,
        );
        return;
      }
      setLogicalProjectDraftThreadId(logicalKey, resolved.projectRef, draftId, {
        ...(resolved.kind === "existing-group" ? { envMode: "worktree" } : {}),
        selectedProjectIds: null,
        groupTitle: null,
      });
      seedDraftModelSelection(draftId, resolved.projectRef);
      return;
    }
    if (!composerDraftHasUserContent(getComposerDraft(draftId))) {
      void openProjectDraft(resolved.primaryProjectRef, {
        logicalProjectKey: resolved.logicalProjectKey,
        envMode: "worktree",
        selectedProjectIds: resolved.selectedProjectIds,
        groupTitle: pendingGroupTitle?.trim() || draftSession?.groupTitle?.trim() || resolved.title,
      });
      return;
    }
    setLogicalProjectDraftThreadId(
      resolved.logicalProjectKey,
      resolved.primaryProjectRef,
      draftId,
      {
        envMode: "worktree",
        selectedProjectIds: resolved.selectedProjectIds,
        groupTitle: pendingGroupTitle?.trim() || draftSession?.groupTitle?.trim() || resolved.title,
      },
    );
    seedDraftModelSelection(draftId, resolved.primaryProjectRef);
  };

  const stageSelectedProjects = (nextProjects: readonly (typeof projects)[number][]) => {
    if (nextProjects.length === 0) return;
    if (!resolveDraftProjectSelection(nextProjects, projects)) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: t("Choose up to 16 repositories from one environment."),
        }),
      );
      return;
    }
    setPendingSelection({
      environmentId: nextProjects[0]!.environmentId,
      projectIds: nextProjects.map((project) => project.id),
    });
    setPendingGroupTitle((title) => title ?? draftSession?.groupTitle ?? null);
  };

  const toggleProjectEntry = (entry: (typeof menuEntries)[number]) => {
    if (!canCombineEntry(entry)) return;
    const selected = selectedMember(entry);
    const member = selected ?? entry.targetProject;
    const targetEnvId = member.environmentId;

    const envProjectsById = new Map(
      projects
        .filter((candidate) => candidate.environmentId === targetEnvId)
        .map((candidate) => [candidate.id, candidate] as const),
    );
    const currentSelected = selectedProjectIdsForDraft.flatMap((id) => {
      const found = envProjectsById.get(id);
      return found ? [found] : [];
    });
    if (selected) {
      if (currentSelected.length <= 1) return;
      stageSelectedProjects(currentSelected.filter((candidate) => candidate.id !== member.id));
      return;
    }
    stageSelectedProjects([...currentSelected, member]);
  };

  const makePrimaryProject = (projectId: ProjectId) => {
    if (!selectedEnvironmentId || selectedProjectIdsForDraft.length < 2) return;
    const envProjectsById = new Map(
      projects
        .filter((candidate) => candidate.environmentId === selectedEnvironmentId)
        .map((candidate) => [candidate.id, candidate] as const),
    );
    const currentSelected = selectedProjectIdsForDraft.flatMap((id) => {
      const found = envProjectsById.get(id);
      return found ? [found] : [];
    });
    const nextPrimary = currentSelected.find((candidate) => candidate.id === projectId);
    if (!nextPrimary || currentSelected[0]?.id === projectId) return;
    stageSelectedProjects([
      nextPrimary,
      ...currentSelected.filter((candidate) => candidate.id !== projectId),
    ]);
  };

  const selectedProjectsResolved =
    selectedEnvironmentId === null
      ? []
      : selectedProjectIdsForDraft.flatMap((id) => {
          const found = projects.find(
            (candidate) => candidate.environmentId === selectedEnvironmentId && candidate.id === id,
          );
          return found ? [found] : [];
        });
  const pendingResolved = pendingSelection
    ? resolveDraftProjectSelection(selectedProjectsResolved, projects)
    : null;
  const groupTitle =
    pendingGroupTitle ??
    (pendingResolved?.kind === "adhoc-group"
      ? pendingResolved.title
      : pendingResolved?.project.title) ??
    draftSession?.groupTitle ??
    "";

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

  const projectSelector = shouldShowProjectMenu ? (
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
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (!open) {
          closePicker();
          return;
        }
        suppressNextChangeRef.current = false;
        setPopupMounted(true);
        setPickerOpen(true);
        setPickerQuery("");
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      value={selectedKey}
      onValueChange={(key, eventDetails) => {
        if (suppressNextChangeRef.current) {
          suppressNextChangeRef.current = false;
          return;
        }
        if (!key) return;
        if (key === ADD_PROJECT_VALUE) {
          closePicker();
          openAddProject();
          return;
        }
        const entry = projectEntryByKey.get(key);
        if (!entry) return;
        const isToggleEvent =
          eventDetails.event instanceof MouseEvent &&
          (eventDetails.event.shiftKey || eventDetails.event.metaKey || eventDetails.event.ctrlKey);
        if (isToggleEvent && canCombineEntry(entry)) {
          eventDetails.cancel();
          toggleProjectEntry(entry);
          return;
        }
        closePicker();
        if (!isAdhocGroupDraft && key === activeProjectKey) {
          return;
        }
        void selectProject(readNewThreadProject(entry.targetProject));
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <ComboboxTrigger
              render={<InlineButton tone="picker" />}
              // A combobox is named only by attributes, never by the project name inside it.
              aria-label={
                isScratchDraft ? t("No project") : (displayProjectTitle ?? t("Choose a project"))
              }
              data-draft-project-trigger=""
              className="pointer-events-auto min-w-0 max-w-full align-baseline"
            />
          }
        >
          <ProjectLabel
            name={isScratchDraft ? t("No project") : (displayProjectTitle ?? t("Choose a project"))}
            project={isScratchDraft ? undefined : (activeProjectGroup ?? undefined)}
            {...(isAdhocGroupDraft ? { kindOverride: "group" as const } : {})}
          />
        </TooltipTrigger>
        {displayProjectTitle && !isScratchDraft ? (
          <TooltipPopup side="top" dir={textDirection(displayProjectTitle)}>
            {displayProjectTitle}
          </TooltipPopup>
        ) : null}
      </Tooltip>
      <ComboboxPopup
        align="center"
        className="w-80 overflow-hidden"
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={t("Search projects")}
          placeholder={t("Search projects...")}
          value={pickerQuery}
          onChange={(event) => setPickerQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            const highlighted = combobox.getHighlightedKey();
            const entry = highlighted ? projectEntryByKey.get(highlighted) : undefined;
            const group = entry?.group;
            if (group && canPinProjectGroup(group) && isProjectPinShortcut(event, keybindings)) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(group);
              return;
            }
            if (
              entry &&
              canCombineEntry(entry) &&
              event.shiftKey &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey &&
              event.key === "Enter"
            ) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectEntry(entry);
            }
          }}
        />
        <ComboboxEmpty>{t("No matching projects.")}</ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={pickerQuery}
          renderItem={(key, index) => {
            const label = labelForKey(key);
            const entry = projectEntryByKey.get(key);
            const selected = entry !== undefined && selectedMember(entry) !== undefined;
            const combinable = entry ? canCombineEntry(entry) : false;
            return (
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                hideIndicator
                selectedFill={!isAdhocGroupDraft}
                value={key}
              >
                {key === ADD_PROJECT_VALUE ? (
                  <FolderPlusIcon className="size-4 shrink-0" />
                ) : entry ? (
                  <span className="relative flex shrink-0">
                    <ProjectFavicon
                      project={entry.group}
                      fallbackProjects={groupIconFallbacks(entry.group.memberProjects, entry.group)}
                      className="size-4 shrink-0"
                      defer
                    />
                    {selectedProjectIdsForDraft.length > 1 && selected ? (
                      <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
                        <CheckIcon
                          className="size-2 text-primary-foreground"
                          strokeWidth={4}
                          aria-hidden
                        />
                      </span>
                    ) : null}
                  </span>
                ) : null}
                <SharedTooltipTrigger
                  render={<span className="min-w-0 flex-1 text-sm" />}
                  label={label}
                  side="top"
                >
                  <ProjectLabel name={label} project={entry?.group} />
                </SharedTooltipTrigger>
                {entry && canPinProjectGroup(entry.group) ? (
                  <ProjectPinButton
                    name={entry.group.displayName}
                    pinned={entry.group.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() => toggleProjectGroupPin(entry.group)}
                  />
                ) : null}
                {entry && multiRepoEnvironmentIds.size > 0 ? (
                  <span className="flex shrink-0">
                    <Checkbox
                      checked={selected}
                      tabIndex={-1}
                      aria-label={
                        selected
                          ? t("Remove {name} from group", { name: entry.group.displayName })
                          : t("Combine with {name}", { name: entry.group.displayName })
                      }
                      disabled={!combinable || (selected && selectedProjectIdsForDraft.length <= 1)}
                      onPointerDown={(event) => event.stopPropagation()}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        suppressNextChangeRef.current = true;
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        suppressNextChangeRef.current = false;
                      }}
                      onCheckedChange={() => toggleProjectEntry(entry)}
                    />
                  </span>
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
        {(pendingSelection || isAdhocGroupDraft) && draftId ? (
          <div className="space-y-2 border-t border-border/70 px-3 py-2.5">
            <Label>{t("Primary repository")}</Label>
            <div className="max-h-32 overflow-y-auto">
              <RadioGroup
                aria-label={t("Primary repository")}
                value={selectedProjectIdsForDraft[0] ?? ""}
                onValueChange={(value) => {
                  const project = selectedProjectsResolved.find((entry) => entry.id === value);
                  if (project) makePrimaryProject(project.id);
                }}
              >
                {selectedProjectsResolved.map((project) => (
                  <Label key={project.id}>
                    <Radio value={project.id} />
                    <span className="truncate">{project.title}</span>
                  </Label>
                ))}
              </RadioGroup>
            </div>
            {selectedProjectIdsForDraft.length > 1 ? (
              <Input
                size="sm"
                aria-label={t("Group name")}
                placeholder={t("Group name")}
                value={groupTitle}
                maxLength={200}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    applySelectedProjects(selectedProjectsResolved);
                    closePicker();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    closePicker();
                  }
                }}
                onChange={(event) => {
                  setPendingGroupTitle(event.target.value);
                }}
              />
            ) : null}
            <div className="flex justify-end">
              <Button
                size="sm"
                onClick={() => {
                  if (pendingSelection || pendingGroupTitle !== null)
                    applySelectedProjects(selectedProjectsResolved);
                  closePicker();
                }}
              >
                {t("Done")}
              </Button>
            </div>
          </div>
        ) : null}
      </ComboboxPopup>
    </Combobox>
  ) : (
    <button
      type="button"
      onClick={openAddProject}
      className="pointer-events-auto inline min-w-0 max-w-full cursor-pointer border-muted-foreground/35 border-b border-dotted text-muted-foreground/60 transition-colors hover:border-muted-foreground/60 hover:text-muted-foreground/80 focus-visible:rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <DraftProjectName value={displayProjectTitle ?? t("Add a project")} singleLine />
    </button>
  );

  const noProjectShortcut = shortcutLabelForCommand(keybindings, "chat.newWithoutProject");
  const orStartWithoutProject =
    scratchWorkspaceRoot !== null && !isScratchDraft && (hasResolvedProject || canChooseProject) ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <InlineButton
              tone="muted"
              className="pointer-events-auto"
              onClick={() =>
                void startScratch().then((started) => {
                  if (started) {
                    document.querySelector<HTMLElement>("[data-draft-project-trigger]")?.focus();
                  }
                })
              }
            />
          }
        >
          {t("or start without a project")}
        </TooltipTrigger>
        {noProjectShortcut ? <TooltipPopup side="bottom">{noProjectShortcut}</TooltipPopup> : null}
      </Tooltip>
    ) : null;

  if (isScratchDraft && isTriageDraftPrompt) {
    const environment = environments.find(
      (entry) => entry.environmentId === activeProject.environmentId,
    );
    return (
      <TriageDraftHero
        machineLabel={environment?.label ?? null}
        serverVersion={environment?.serverConfig?.environment.serverVersion ?? null}
      />
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
      {hasResolvedProject && !isScratchDraft ? (
        <DraftHeroProjectHeading projectName={displayProjectTitle ?? t("Choose a project")}>
          {projectSelector}
        </DraftHeroProjectHeading>
      ) : (
        <h1 className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
          {isScratchDraft ? (
            t("What should we work on?")
          ) : canChooseProject ? (
            <>
              {beforeProject}
              {projectSelector}
              {afterProject}
            </>
          ) : (
            t("Add a project to start")
          )}
        </h1>
      )}
      {scratchWorkspaceRoot === null ? null : (
        <p className="mt-2 flex h-6 w-full items-center justify-center text-sm">
          {isScratchDraft ? projectSelector : orStartWithoutProject}
        </p>
      )}
      {groupName === null || !sendsToGroup ? null : (
        <p className="mt-2 flex max-w-full items-center justify-center gap-1.5 text-muted-foreground text-sm">
          <ListTreeIcon aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0 truncate">{gt`In group ${{ name: groupName }}`}</span>
        </p>
      )}
    </div>
  );
}
