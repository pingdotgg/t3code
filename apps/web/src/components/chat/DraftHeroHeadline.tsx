import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { DraftId } from "~/composerDraftStore";
import { useComposerDraftStore } from "~/composerDraftStore";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { isStudioProject } from "@t3tools/contracts/orchestrationProject";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { T, useGT, Var } from "gt-react";
import {
  ChevronDownIcon,
  FolderPlusIcon,
  LayersIcon,
  ListTreeIcon,
  MessageSquareDashedIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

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
import {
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
  type SidebarProjectSnapshot,
} from "~/sidebarProjectGrouping";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { InlineButton } from "../ui/button";
import { DraftProjectName } from "./DraftProjectName";
import { DraftHeroProjectHeading } from "./DraftHeroProjectHeading";
import { TriageDraftHero } from "./TriageDraftHero";
import {
  showsDraftHeroNoProjectItem,
  showsDraftHeroNoProjectPicker,
} from "~/composerContextRow/composerContextRowSurface";
import {
  cancelMoveDraftIntoAddedProject,
  moveDraftIntoNextAddedProject,
} from "~/composerContextRow/draftIntoAddedProject";
import { projectIconColorClassName } from "~/projectIconColors";

const ADD_PROJECT_VALUE = "add-project";
// Picker value for V1's "No project" row (`showsDraftHeroNoProjectItem`).
const NO_PROJECT_VALUE = "no-project";

/** "owner/repo" names show as just the repo. */
const projectNameOnly = (name: string) => name.split("/").at(-1)?.trim() || name;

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
  const gt = useGT();
  const projects = useProjects();
  const visibleThreads = useVisibleThreadShells();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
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

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectGroups = useSortedProjectGroups(environmentLabelById);
  const pickableGroups = pickableProjectGroups(projectGroups).filter(
    (group) => !isStudioProject(group),
  );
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
  const activeProjectKey = activeProjectGroup?.projectKey ?? "";
  const hasResolvedProject = activeProjectTitle !== null;
  const canChooseProject = pickableGroups.some((group) =>
    group.memberProjects.some(isPickableProjectMember),
  );
  const shouldShowProjectMenu = canChooseProject;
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
  // Our surface's line under the heading of a draft without a project, where
  // upstream shows its "No project" picker.
  const offersProjectLine = isScratchDraft && !showsDraftHeroNoProjectPicker();
  // Adding a project from that line takes this draft along (`draftIntoAddedProject`).
  const addProject = () => {
    if (offersProjectLine && draftId && activeProjectRef) {
      moveDraftIntoNextAddedProject(draftId, activeProjectRef);
    }
    openAddProject();
  };
  useEffect(() => {
    if (!offersProjectLine || !draftId) return;
    return () => cancelMoveDraftIntoAddedProject(draftId);
  }, [draftId, offersProjectLine]);

  // Cue's quick projects row and "or add a project" line need the project list while the picker
  // is closed; the picker itself builds its own rows only while open.
  const menuEntries = buildSidebarProjectPickerEntries({
    groups: pickableGroups,
    preferredProjectRef: activeProjectRef,
  }).filter(
    ({ targetProject }) =>
      !isScratchProject(targetProject, scratchWorkspaceRootFor(targetProject.environmentId)),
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

  const projectTriggerContent =
    hasResolvedProject && !isScratchDraft ? (
      <span className="inline-flex max-w-full items-baseline gap-1.5 font-medium text-primary underline decoration-primary/40 decoration-dotted underline-offset-4">
        {activeProjectGroup ? (
          <ProjectFavicon
            project={activeProjectGroup}
            className="size-[0.8em] shrink-0 self-center"
          />
        ) : null}
        <DraftProjectName
          value={
            resolvedProjectTitle ? projectNameOnly(resolvedProjectTitle) : gt`Choose a project`
          }
          singleLine
        />
        <ChevronDownIcon className="size-[0.6em] shrink-0 self-center opacity-70" />
      </span>
    ) : isScratchDraft ? (
      <span className="inline-flex max-w-full items-center gap-1.5 font-medium text-muted-foreground transition-colors hover:text-foreground">
        <MessageSquareDashedIcon aria-hidden="true" className="size-4 shrink-0" />
        <DraftProjectName value={gt`No project`} singleLine />
        <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-70" />
      </span>
    ) : undefined;
  const projectSelector = shouldShowProjectMenu ? (
    <DraftHeroProjectPicker
      pickableGroups={pickableGroups}
      activeProjectRef={activeProjectRef}
      activeProjectKey={activeProjectKey}
      resolvedProjectTitle={resolvedProjectTitle}
      isScratchDraft={isScratchDraft}
      showProjectEnvironments={showProjectEnvironments}
      primaryEnvironmentId={primaryEnvironmentId}
      environmentMachineById={environmentMachineById}
      keybindings={keybindings}
      scratchWorkspaceRootFor={scratchWorkspaceRootFor}
      triggerContent={projectTriggerContent}
      showNoProjectItem={
        scratchWorkspaceRoot !== null && !isScratchDraft && showsDraftHeroNoProjectItem()
      }
      onSelectProject={selectProject}
      onStartWithoutProject={() => void startScratch()}
      onOpenAddProject={addProject}
    />
  ) : (
    <button
      type="button"
      onClick={openAddProject}
      className="pointer-events-auto inline min-w-0 max-w-full cursor-pointer border-muted-foreground/35 border-b border-dotted text-muted-foreground/60 transition-colors hover:border-muted-foreground/60 hover:text-muted-foreground/80 focus-visible:rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <DraftProjectName value={resolvedProjectTitle ?? gt`Add a project`} singleLine />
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
          <T>or start without a project</T>
        </TooltipTrigger>
        {noProjectShortcut ? <TooltipPopup side="bottom">{noProjectShortcut}</TooltipPopup> : null}
      </Tooltip>
    ) : null;

  const projectLine = !offersProjectLine ? null : menuEntries.length > 0 ? (
    projectSelector
  ) : (
    <InlineButton tone="muted" className="pointer-events-auto" onClick={addProject}>
      <T>or add a project</T>
    </InlineButton>
  );
  // One click moves the draft to another recently used project, on a single row.
  const latestActivityByProjectKey = new Map<string, number>();
  for (const thread of visibleThreads) {
    if (thread.archivedAt !== null) continue;
    const timestamp = Date.parse(thread.updatedAt);
    if (!Number.isFinite(timestamp)) continue;
    const key = scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
    const current = latestActivityByProjectKey.get(key) ?? 0;
    if (timestamp > current) {
      latestActivityByProjectKey.set(key, timestamp);
    }
  }
  const quickProjects = draftId
    ? menuEntries
        .filter(({ group }) => group.projectKey !== activeProjectKey)
        .map((entry, index) => {
          let latestMs = Date.parse(entry.targetProject.updatedAt) || 0;
          for (const ref of entry.group.memberProjectRefs) {
            const activityMs = latestActivityByProjectKey.get(scopedProjectKey(ref)) ?? 0;
            if (activityMs > latestMs) {
              latestMs = activityMs;
            }
          }
          return { entry, index, latestMs };
        })
        .toSorted((left, right) => right.latestMs - left.latestMs || left.index - right.index)
        .slice(0, 4)
        .map(({ entry }) => entry)
    : [];
  if (activeProject !== null && isStudioProject(activeProject)) {
    return (
      <div
        data-testid="studio-draft-hero"
        className="mx-auto flex w-full max-w-2xl flex-col items-center gap-2 text-center"
      >
        <div className="inline-flex items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted/70">
            {activeProject.projectIcon || activeProject.faviconPath ? (
              <ProjectFavicon project={activeProject} className="size-4.5" />
            ) : (
              <LayersIcon aria-hidden="true" className="size-4 text-muted-foreground" />
            )}
          </span>
          <h1 className="font-semibold text-2xl text-foreground tracking-tight">
            {activeProject.title}
          </h1>
        </div>
        <p className="text-sm text-muted-foreground">
          <T>New chat in this Studio</T>
        </p>
      </div>
    );
  }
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
        <DraftHeroProjectHeading
          projectName={
            resolvedProjectTitle ? projectNameOnly(resolvedProjectTitle) : gt`Choose a project`
          }
        >
          {projectSelector}
        </DraftHeroProjectHeading>
      ) : (
        <h1 className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
          {isScratchDraft ? (
            <T>What should we work on?</T>
          ) : canChooseProject ? (
            <T>
              <Var>{projectSelector}</Var> to start
            </T>
          ) : (
            <T>Add a project to start</T>
          )}
        </h1>
      )}
      {scratchWorkspaceRoot === null ? null : (
        <p className="mt-2 flex h-6 w-full items-center justify-center text-sm">
          {isScratchDraft
            ? showsDraftHeroNoProjectPicker()
              ? projectSelector
              : projectLine
            : orStartWithoutProject}
        </p>
      )}
      {quickProjects.length > 0 ? (
        <div
          data-draft-quick-projects=""
          className="pointer-events-auto mt-4 flex w-full max-w-3xl flex-nowrap items-center justify-center gap-2 overflow-hidden"
        >
          {quickProjects.map(({ group, targetProject }) => (
            <button
              key={group.projectKey}
              type="button"
              onClick={() => selectProject(targetProject)}
              className="flex h-8 min-w-0 max-w-48 shrink cursor-pointer items-center gap-2 rounded-full border border-border bg-background/60 px-3 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <ProjectFavicon project={group} className="size-4 shrink-0" />
              <span className="truncate">{projectNameOnly(group.displayName)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {groupName === null || !sendsToGroup ? null : (
        <p className="mt-2 flex max-w-full items-center justify-center gap-1.5 text-muted-foreground text-sm">
          <ListTreeIcon aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0 truncate">{gt`In group ${{ name: groupName }}`}</span>
        </p>
      )}
    </div>
  );
}

function DraftHeroProjectPicker({
  pickableGroups,
  activeProjectRef,
  activeProjectKey,
  resolvedProjectTitle,
  isScratchDraft,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  scratchWorkspaceRootFor,
  triggerContent,
  showNoProjectItem,
  onSelectProject,
  onStartWithoutProject,
  onOpenAddProject,
}: {
  readonly pickableGroups: readonly SidebarProjectSnapshot[];
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectKey: string;
  readonly resolvedProjectTitle: string | null;
  readonly isScratchDraft: boolean;
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly scratchWorkspaceRootFor: (environmentId: EnvironmentId) => string | null;
  /** Cue's trigger look; upstream's plain project name without it. */
  readonly triggerContent?: ReactNode;
  /** V1's "No project" row (`showsDraftHeroNoProjectItem`). */
  readonly showNoProjectItem: boolean;
  readonly onSelectProject: (project: EnvironmentProject) => void;
  readonly onStartWithoutProject: () => void;
  readonly onOpenAddProject: () => void;
}) {
  const gt = useGT();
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
  // The active project always leads buildSidebarProjectPickerEntries, so seeding it while closed
  // lets Base UI resolve selectedIndex = 0 before open without building every picker entry.
  const baseKeys: readonly string[] = hasPopupContent
    ? [
        ...(showNoProjectItem ? [NO_PROJECT_VALUE] : []),
        ...menuEntries.map(({ group }) => group.projectKey),
        ADD_PROJECT_VALUE,
      ]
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
          if (key === NO_PROJECT_VALUE) return baseFilter.contains(gt`No project`, pickerSearch);
          const entry = projectEntryByKey.get(key);
          return (
            entry !== undefined &&
            baseFilter.contains(entry.group.displayName.normalize("NFC"), pickerSearch)
          );
        });
  const labelForKey = (key: string) =>
    key === ADD_PROJECT_VALUE
      ? gt`Add project`
      : key === NO_PROJECT_VALUE
        ? gt`No project`
        : (projectEntryByKey.get(key)?.group.displayName ?? key);
  const selectedKey =
    activeProjectKey.length > 0 && orderedKeys.includes(activeProjectKey) ? activeProjectKey : null;
  const initialSelectedIndex =
    hasPopupContent && selectedKey !== null ? orderedKeys.indexOf(selectedKey) : -1;
  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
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
      onStartWithoutProject();
      return;
    }
    const entry = projectEntryByKey.get(key);
    if (!entry || key === activeProjectKey) {
      return;
    }
    onSelectProject(readNewThreadProject(entry.targetProject));
  };

  const listExtraData = {
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    pickableGroups,
  };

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
      value={selectedKey}
      onValueChange={(key) => {
        if (!key) return;
        commitSelection(key);
      }}
    >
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
          {triggerContent ?? <DraftProjectName value={triggerLabel} singleLine />}
        </TooltipTrigger>
        {resolvedProjectTitle && !isScratchDraft ? (
          <TooltipPopup side="top" dir={textDirection(resolvedProjectTitle)}>
            {resolvedProjectTitle}
          </TooltipPopup>
        ) : null}
      </Tooltip>
      <ComboboxPopup
        align="center"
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
                hideIndicator
                value={key}
              >
                {key === ADD_PROJECT_VALUE ? (
                  <FolderPlusIcon className="size-4 shrink-0" />
                ) : key === NO_PROJECT_VALUE ? (
                  // Boxed like ProjectFavicon so the label lines up with project rows.
                  <span
                    aria-hidden="true"
                    className={`inline-flex size-4 shrink-0 ${projectIconColorClassName("gray")}`}
                  >
                    <MessageSquareDashedIcon className="size-full" />
                  </span>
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
