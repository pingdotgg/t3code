import { createWorktreeWhileTyping } from "@t3tools/client-runtime/state/vcs";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { DraftEnvironmentControl } from "./DraftEnvironmentControl";
import { NativeScrollEdgeEffectsContext } from "../../native/NativeScrollViewMarker";
import { DraftThreadHeader } from "./DraftThreadHeader";
import { useComposerAttachmentActions } from "../../state/use-composer-attachment-actions";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { submittedThreadParams } from "./thread-route-state";
import { ThreadScreenBinding, ThreadScreenFallback } from "./ThreadScreenHost";
import { draftThreadShell } from "./draft-thread-shell";
import { useRememberThreadProject } from "./useRememberThreadProject";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { connectionTone } from "../connection/connectionTone";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import { AppBar } from "../../components/ui/AppBar";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { sameModel } from "@t3tools/client-runtime/multiple-models";
import { wakeSandboxForSend } from "../sandboxes/threadSandboxMenu";
import { useNewTaskSandbox } from "../sandboxes/useNewTaskSandbox";
import { sandboxOperationAtom, cancelSandboxOperation } from "../../state/sandbox";

import * as Dialog from "../../components/ui/Dialog";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CommonActions,
  StackActions,
  useIsFocused,
  useNavigation,
  usePreventRemove,
  useRoute,
} from "@react-navigation/native";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { KeyboardController, KeyboardStickyView } from "react-native-keyboard-controller";

import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import { composerContextImportsAtom } from "../../state/use-composer-drafts";
import { abortComposerDraftOperations } from "../../state/composerDraftOperations";
import { composerContextSendBlockReason } from "../../lib/composerContext";
import { ComposerInlineControl } from "../../components/ComposerToolbar";

import {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
  composerAttachmentUploadsAtom,
} from "../../state/composer-attachment-uploads";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";

import { makeTurnCommandMetadata } from "../../lib/commandMetadata";

import {
  clearComposerDraftContent,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  updateComposerDraftSettings,
  scheduleUnusedComposerAttachmentCleanup,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import { shownConnectionPhaseAtom } from "../../state/threads";
import { readNewThreadProject } from "../../state/new-thread-project";
import { useProjectClone } from "../../state/projectClones";
import { projectEnvironment } from "../../state/projects";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectCloneBanner } from "./ProjectCloneBanner";
import {
  describeUnavailableModelSelection,
  isModelSelectionUnavailable,
  resolveSelectableModelSelection,
} from "../../lib/modelOptions";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import {
  useRemoteConnections,
  useRemoteEnvironmentRuntime,
} from "../../state/use-remote-environment-registry";
import { useNewTaskFlow } from "./new-task-flow-provider";
import {
  nextEnvironmentId,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands";
import { resolveProjectThreadCreationBranch } from "./projectThreadCreationValidation";
import { resolveDraftProjectSelection } from "./new-task-project-selection";
import {
  resolveNewTaskBranchLabel,
  resolveNewTaskWorkspaceLabel,
} from "./new-task-context-presentation";
import {
  handedShareIdAtom,
  incomingShareImports,
  noHandedShareIdAtom,
  useIncomingShare,
} from "../sharing/IncomingShareProvider";
import { idleShareFlagAtom, idleShareImportPhaseAtom } from "./incomingShareImport";
import { newTaskFlowKey } from "./new-task-flow-state";
import { NewTaskWorkspaceControl, NewTaskSandboxControl } from "./NewTaskWorkspaceControl";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { appAtomRegistry } from "../../state/atom-registry";
import { vcsEnvironment } from "../../state/vcs";
import { mobilePreferencesAtom } from "../../state/preferences";

import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";

// Below this (keyboard up on iPad, phone landscape) the hero cannot fit above the composer,
// so the project and environment pickers move into the composer controls instead.
const SHORT_DRAFT_VIEWPORT_HEIGHT = 380;
const NO_CONNECTION_PHASE_ATOM = Atom.make(undefined);
const HEADING_PROJECT_SLOT = "\uE000";

function NewTaskWorkspaceIcon(props: {
  readonly workspaceMode: "local" | "worktree";
  readonly worktreePath: string | null;
  readonly size: number;
}) {
  if (props.workspaceMode === "local" && props.worktreePath === null) {
    return (
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    );
  }

  const boxSize = (14 * props.size) / 16;
  return (
    <View
      className="size-4"
      style={Platform.OS === "android" ? { width: boxSize, height: boxSize } : undefined}
    >
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
      <View
        className="absolute -right-1 -bottom-1"
        style={
          Platform.OS === "android" ? { right: -boxSize / 4, bottom: -boxSize / 4 } : undefined
        }
      >
        <SymbolView
          name="arrow.triangle.branch"
          size={Math.round((9 * props.size) / 16)}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </View>
    </View>
  );
}

/** Names the group a group draft's thread joins; a machine with Thread groups off joins none. */
function DraftGroupNote(props: {
  readonly draftKey: string | null;
  readonly sendsToGroup: boolean;
}) {
  const gt = useGT();
  const name = useComposerDraft(props.draftKey).group?.name;
  if (!props.sendsToGroup || name === undefined) return null;
  return (
    <View className="max-w-full flex-row items-center justify-center gap-1.5">
      <SymbolView
        name="list.bullet.indent"
        size={14}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
      <Text className="min-w-0 shrink text-sm text-foreground-muted" numberOfLines={1}>
        {gt`In group ${{ name }}`}
      </Text>
    </View>
  );
}

export function NewTaskDraftScreen(props: {
  readonly initialProjectRef?: {
    readonly environmentId?: string;
    readonly projectId?: string;
    readonly branch?: string | null;
    readonly worktreePath?: string | null;
    readonly cloning?: boolean;
  };
  readonly draftId?: string;
  readonly incomingShareId?: string;
  /** The group the new thread joins; stamped on the draft the route project creates. */
  readonly group?: ThreadGroup;
}) {
  const gt = useGT();
  const m = useMessages();
  const [creationMetadata, setCreationMetadata] = useState(makeTurnCommandMetadata);
  const cancelledFreshSend = useRef(false);
  const projects = useProjects();
  const flow = useNewTaskFlow();
  const sandbox = useNewTaskSandbox({ skipInsideSandbox: !flow.multipleModels });
  const operation = useAtomValue(sandboxOperationAtom);
  const freshSandboxes =
    sandbox.draftInSandbox && flow.multipleModels?.freshSandboxPerModel === true;
  const creatingFreshSandbox =
    flow.submitting &&
    freshSandboxes &&
    operation?.kind === "create" &&
    operation.phase === "running";
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const goBack = useWorkspaceBackNavigation();
  const currentRoute = useRoute();
  const flowKey = newTaskFlowKey(currentRoute);
  const { getShare, isLoading: isIncomingShareInboxLoading } = useIncomingShare();
  const { projectScopes, selectedProject, selectedProjectKey, setProject } = flow;
  // selectedProject falls back to the environment's first project; remember only a chosen one.
  const hasExplicitProject =
    selectedProject !== null &&
    selectedProjectKey === scopedProjectKey(selectedProject.environmentId, selectedProject.id);
  useRememberThreadProject(hasExplicitProject ? selectedProject : null);
  const selectedProjectLabel = (() => {
    if (!selectedProject) return null;
    const scope = projectScopes.find((candidate) =>
      candidate.projectRefs.some(
        (ref) =>
          ref.environmentId === selectedProject.environmentId &&
          ref.projectId === selectedProject.id,
      ),
    );
    return scope?.title ?? selectedProject.title;
  })();
  const { onReconnectEnvironment } = useRemoteConnections();
  const environmentRuntime = useRemoteEnvironmentRuntime(selectedProject?.environmentId ?? null);
  const connectionState = environmentRuntime?.connectionState ?? "offline";
  const selectedEnvironmentServerConfig = useEnvironmentServerConfig(
    selectedProject?.environmentId ?? null,
  );
  const environmentConnected = connectionState === "connected";
  const showsOffline =
    useAtomValue(
      selectedProject === null
        ? NO_CONNECTION_PHASE_ATOM
        : shownConnectionPhaseAtom(selectedProject.environmentId),
    ) !== "connected";
  const canOperate = useEnvironmentScope(
    selectedProject?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const projectCloneState = useProjectClone(
    selectedProject
      ? { environmentId: selectedProject.environmentId, projectId: selectedProject.id }
      : null,
  );
  const projectClone = projectCloneState === "pending" ? null : projectCloneState;
  const awaitingKnownClone =
    projectCloneState === "pending" &&
    props.initialProjectRef?.cloning === true &&
    selectedProject !== null &&
    selectedProject.id === props.initialProjectRef.projectId &&
    selectedProject.environmentId === props.initialProjectRef.environmentId;
  const cloneBlocksStart =
    awaitingKnownClone || (projectClone !== null && projectClone.phase !== "done");
  const cancelProjectClone = useAtomCommand(sourceControlEnvironment.cancelProjectClone, {
    reportFailure: false,
  });
  const retryProjectClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    reportFailure: false,
  });
  const runCloneAction = async (
    title: string,
    action: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
  ) => {
    const result = await action();
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      Dialog.alert(title, errorDisplayMessage(error, m) ?? gt`An error occurred.`);
    }
  };
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const removeClonedProject = async () => {
    if (!selectedProject) return;
    const removed = selectedProject;
    const result = await deleteProject({
      environmentId: removed.environmentId,
      input: { projectId: removed.id },
    });
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      Dialog.alert(
        gt`Failed to remove project`,
        errorDisplayMessage(error, m) ?? gt`An error occurred.`,
      );
      return;
    }
    if (flow.getSelectedProjectKey() === scopedProjectKey(removed.environmentId, removed.id)) {
      navigation.dispatch(StackActions.replace("Home"));
    }
  };
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const attachmentBlockReason = selectedProject
    ? composerAttachmentUploadBlockReason(
        {
          environmentId: selectedProject.environmentId,
          attachments: flow.attachments,
          connected: environmentConnected,
          serverConfig: selectedEnvironmentServerConfig,
          states: uploadStates,
        },
        m,
      )
    : null;
  const attachmentsUploading =
    environmentConnected &&
    selectedProject !== null &&
    composerAttachmentsStillUploading({
      environmentId: selectedProject.environmentId,
      attachments: flow.attachments,
      serverConfig: selectedEnvironmentServerConfig,
      states: uploadStates,
    });
  const queuesInsteadOfStarting = !environmentConnected || attachmentsUploading;
  const promptInputRef = useRef<ComposerEditorHandle>(null);
  const loadedBranchesProjectKeyRef = useRef<string | null>(null);
  const [isReturningToProjectPicker, setIsReturningToProjectPicker] = useState(false);
  const incomingShare = props.incomingShareId ? getShare(props.incomingShareId) : null;
  const hasProject =
    hasExplicitProject ||
    Boolean(
      props.initialProjectRef?.environmentId &&
      props.initialProjectRef.projectId &&
      projects.some(
        (project) =>
          project.environmentId === props.initialProjectRef?.environmentId &&
          project.id === props.initialProjectRef?.projectId,
      ),
    );
  // A route naming a draft that is gone, or whose project is gone, also
  // returns to the picker; a draft that survives goes along with it.
  const unopenable =
    flow.unopenableRouteDraft?.flowKey === flowKey ? flow.unopenableRouteDraft : null;
  const pickerDraftId = unopenable?.kind === "pickProject" ? unopenable.draftId : undefined;
  const isProjectPickerReturnActive =
    (isReturningToProjectPicker && !hasProject) || unopenable !== null;
  const isIncomingShareAwaitingServerConfig = Boolean(
    incomingShare?.attachments.some((attachment) => attachment.type === "file") &&
    selectedEnvironmentServerConfig === null,
  );
  const routeImportedShare = useAtomValue(
    flowKey !== undefined && props.incomingShareId
      ? incomingShareImports.importedAtom(flowKey, props.incomingShareId)
      : idleShareFlagAtom,
  );
  const hasImportedIncomingShare = Boolean(
    props.incomingShareId &&
    (routeImportedShare ||
      (flow.draftKey &&
        getComposerDraftSnapshot(flow.draftKey).importedShareIds?.includes(props.incomingShareId))),
  );
  const isIncomingShareUnavailable = Boolean(
    props.incomingShareId &&
    !isIncomingShareInboxLoading &&
    !incomingShare &&
    !hasImportedIncomingShare,
  );
  // The route's share was prepared for the draft's initial project; a handed share joins whichever project is selected.
  const importTargetFor = (share: typeof incomingShare, requireInitialProject: boolean) => {
    if (flowKey === undefined || !flow.draftKey || !selectedProject || !share) return null;
    if (
      share.attachments.some((attachment) => attachment.type === "file") &&
      selectedEnvironmentServerConfig === null
    ) {
      return null;
    }
    const initialEnvironmentId = props.initialProjectRef?.environmentId;
    const initialProjectId = props.initialProjectRef?.projectId;
    if (
      requireInitialProject &&
      initialEnvironmentId &&
      initialProjectId &&
      (selectedProject.environmentId !== initialEnvironmentId ||
        selectedProject.id !== initialProjectId)
    ) {
      return null;
    }
    // A handed share that another project reserved stays in the inbox and resumes there.
    if (
      !requireInitialProject &&
      share.destination &&
      (selectedProject.environmentId !== share.destination.environmentId ||
        selectedProject.id !== share.destination.projectId)
    ) {
      return null;
    }
    return {
      flowKey,
      routeKey: currentRoute.key,
      draftKey: flow.draftKey,
      destination: {
        environmentId: String(selectedProject.environmentId),
        projectId: String(selectedProject.id),
      },
      shareId: share.id,
    };
  };
  const shareImportTarget = props.incomingShareId ? importTargetFor(incomingShare, true) : null;
  const handedShareId = useAtomValue(
    flowKey === undefined ? noHandedShareIdAtom : handedShareIdAtom(flowKey),
  );
  // A share handed to this open draft merges in once the route's own share has finished. Not while
  // submitting: the post-submit clear would drop content the queued message doesn't contain.
  const handedShareImportTarget =
    handedShareId && handedShareId !== props.incomingShareId && !incomingShare && !flow.submitting
      ? importTargetFor(getShare(handedShareId), false)
      : null;
  useAtomValue(
    handedShareImportTarget === null
      ? idleShareImportPhaseAtom
      : incomingShareImports.phaseAtom(handedShareImportTarget),
  );
  const shareImportPhase = useAtomValue(
    shareImportTarget === null
      ? idleShareImportPhaseAtom
      : incomingShareImports.phaseAtom(shareImportTarget),
  );
  // Locks on the route, not the target: the target turns null when server config
  // drops or the project stops matching, while the import keeps writing the draft.
  const isImportingShare = useAtomValue(
    flowKey === undefined ? idleShareFlagAtom : incomingShareImports.inFlightAtom(flowKey),
  );
  const isIncomingShareTransferPending = Boolean(
    incomingShare && shareImportPhase !== "cancelled" && !isIncomingShareAwaitingServerConfig,
  );
  // A failed import waits in a modal alert, and a cancel finishes its undo even
  // after the route leaves, so neither holds the route: the cancel can leave as
  // soon as it is done.
  const isIncomingShareHoldingRoute =
    isIncomingShareTransferPending &&
    shareImportPhase !== "failed" &&
    shareImportPhase !== "cancelling";
  const contextImports = useAtomValue(composerContextImportsAtom);
  const isImportingContext = flow.draftKey ? contextImports[flow.draftKey] === true : false;
  const isComposerInteractionLocked =
    isIncomingShareTransferPending || flow.submitting || isImportingContext;
  const { environments, selectedEnvironmentId, switchEnvironment, switchingToEnvironmentId } = flow;
  const cycleEnvironment = () => {
    if (isComposerInteractionLocked) return true;
    const next = nextEnvironmentId(environments, switchingToEnvironmentId ?? selectedEnvironmentId);
    if (next !== null) void switchEnvironment(next);
    return true;
  };
  const cycleEnvironmentCommands = environments.length > 1 ? (["cycleHost"] as const) : [];
  useHardwareKeyboardCommand(cycleEnvironmentCommands, cycleEnvironment);
  const preventRemove =
    (isIncomingShareHoldingRoute && !isProjectPickerReturnActive) || flow.submitting;
  usePreventRemove(preventRemove, () => undefined);
  const isIncomingShareReady =
    !props.incomingShareId ||
    (hasImportedIncomingShare && !incomingShare) ||
    isIncomingShareUnavailable;
  const appliedInitialProjectKeyRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the picker return once the project arrives, else replaces the route with the picker next frame
  useEffect(() => {
    if (isReturningToProjectPicker && hasProject) {
      // oxlint-disable-next-line react/set-state-in-effect -- Ends the return-to-picker flow once the requested project arrives from the catalog.
      setIsReturningToProjectPicker(false);
    }
    if (!isProjectPickerReturnActive || !isFocused || flow.submitting) {
      return;
    }
    // Wait for usePreventRemove to disable before replacing, or the transfer guard swallows the fallback.
    const frame = requestAnimationFrame(() => {
      navigation.dispatch(
        StackActions.replace("NewTaskProject", {
          incomingShareId: props.incomingShareId,
          draftId: pickerDraftId,
        }),
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [
    flow.submitting,
    isFocused,
    isProjectPickerReturnActive,
    isReturningToProjectPicker,
    navigation,
    pickerDraftId,
    props.incomingShareId,
    hasProject,
  ]);

  const lastInitialProjectRefRef = useRef(props.initialProjectRef);
  const initialPickerRef = useRef<"open" | "dismissed" | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the route or catalog project to the draft once projects load, or opens the picker in the navigator
  useEffect(() => {
    // Reapplying the initial project would silently retarget a draft waiting for a choice.
    if (props.draftId || (flow.draftKey !== null && !selectedProject)) {
      return;
    }
    if (lastInitialProjectRefRef.current !== props.initialProjectRef) {
      lastInitialProjectRefRef.current = props.initialProjectRef;
      appliedInitialProjectKeyRef.current = null;
    }
    const initialEnvironmentId = props.initialProjectRef?.environmentId;
    const initialProjectId = props.initialProjectRef?.projectId;
    if (initialEnvironmentId && initialProjectId) {
      const directProject =
        projects.find(
          (project) =>
            project.environmentId === initialEnvironmentId && project.id === initialProjectId,
        ) ?? null;

      if (directProject) {
        // Apply the route project once or picker changes would immediately revert.
        const directProjectKey = `${directProject.environmentId}:${directProject.id}`;
        if (appliedInitialProjectKeyRef.current === directProjectKey) {
          return;
        }
        // setProject creates the draft, so it also runs when the fallback already shows this project.
        const showsDirectProject =
          flow.draftKey !== null &&
          selectedProject?.environmentId === directProject.environmentId &&
          selectedProject.id === directProject.id;
        if (props.initialProjectRef?.branch) {
          if (!showsDirectProject || !flow.draftKey) {
            setProject(directProject, props.group);
            return;
          }
          // Checkout completed before mount; local mode reuses it while worktree mode would create another.
          updateComposerDraftSettings(flow.draftKey, {
            workspaceSelection: {
              mode: "local",
              branch: props.initialProjectRef.branch,
              worktreePath: props.initialProjectRef.worktreePath ?? null,
              startFromOrigin: false,
            },
          });
        }
        appliedInitialProjectKeyRef.current = directProjectKey;
        if (showsDirectProject) return;
        setProject(directProject, props.group);
        return;
      }

      // The route screen already waited for a share's environment, so its project is gone.
      if ((projects.length > 0 || props.incomingShareId) && !hasExplicitProject) {
        // oxlint-disable-next-line react/set-state-in-effect -- A missing initial project needs a picker only until the draft has its own selection.
        setIsReturningToProjectPicker(true);
      }
      return;
    }

    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
    const selection = resolveDraftProjectSelection(
      selectedProjectKey,
      projects,
      pickableProjectGroups(projectScopes),
      {
        incomingShareId: props.incomingShareId,
        pickerClosed: initialPickerRef.current === "open" && isFocused,
        useLastProject: saved?.useLastProjectForNewThreads,
        lastProject: saved?.lastThreadProject,
      },
    );
    if (selection.kind === "preserve") {
      initialPickerRef.current = null;
      return;
    }
    if (selection.kind === "select") {
      setProject(readNewThreadProject(selection.project));
      return;
    }
    if (selection.kind === "dismiss") {
      initialPickerRef.current = "dismissed";
      goBack();
      return;
    }
    // Open the first picker once; catalog updates must not push it again over a cancelled draft.
    if (initialPickerRef.current !== null) {
      return;
    }
    initialPickerRef.current = "open";
    navigation.dispatch(CommonActions.navigate("NewTaskProject"));
  }, [
    goBack,
    hasExplicitProject,
    isFocused,
    projectScopes,
    projects,
    flow.draftKey,
    props.initialProjectRef,
    props.incomingShareId,
    props.draftId,
    props.group,
    navigation,
    selectedProject,
    selectedProjectKey,
    setProject,
  ]);

  const { loadBranches } = flow;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests the selected project's branch list from the server once per project
  useEffect(() => {
    if (!selectedProject) {
      loadedBranchesProjectKeyRef.current = null;
      return;
    }
    const projectKey = `${selectedProject.environmentId}:${selectedProject.id}`;
    if (loadedBranchesProjectKeyRef.current === projectKey) {
      return;
    }
    loadedBranchesProjectKeyRef.current = projectKey;
    loadBranches();
  }, [loadBranches, selectedProject]);

  const selectedEnvironmentLabel =
    flow.environments.find(
      (environment) => environment.environmentId === flow.selectedEnvironmentId,
    )?.environmentLabel ?? gt`Environment`;
  const availableCurrentBranchName =
    flow.availableBranches.find((branch) => branch.current)?.name ??
    flow.availableBranches.find((branch) => branch.isDefault)?.name ??
    null;
  const selectedBranchName = resolveProjectThreadCreationBranch({
    workspaceMode: flow.workspaceMode,
    selectedBranch:
      flow.selectedBranchName ??
      (flow.workspaceMode === "worktree" ? availableCurrentBranchName : null),
    currentCheckoutBranch: flow.currentCheckoutBranchName,
  });
  const selectedBranchLabel = resolveNewTaskBranchLabel(
    {
      branchName: selectedBranchName,
      startFromOrigin: flow.startFromOrigin,
      workspaceMode: flow.workspaceMode,
      pullRequestReference: flow.pullRequestReference,
    },
    m,
  );
  const workspaceLabel = resolveNewTaskWorkspaceLabel(
    {
      workspaceMode: flow.workspaceMode,
      worktreePath: flow.selectedWorktreePath,
    },
    m,
  );
  const changeDraft = (text: string) => {
    flow.setPrompt(text);
    if (flow.workspaceMode !== "worktree" || flow.pullRequestReference) return;
    createWorktreeWhileTyping(
      appAtomRegistry,
      vcsEnvironment,
      selectedEnvironmentServerConfig,
      flow.selectedProject,
      selectedBranchName,
      flow.startFromOrigin,
    );
  };
  const showBranchLoading =
    environmentConnected && flow.branchesLoading && flow.availableBranches.length === 0;

  const {
    onPickDraftMedia: handlePickMedia,
    onPickDraftFiles: handlePickFiles,
    onNativePasteImages: handleNativePasteImages,
    onNativePasteText: handleNativePasteText,
  } = useComposerAttachmentActions({
    draftKey: flow.draftKey,
    serverConfig: selectedEnvironmentServerConfig,
    locked: isComposerInteractionLocked,
  });

  async function handleStart(): Promise<import("@t3tools/contracts/baseSchemas").MessageId | null> {
    const selectedProject = flow.selectedProject;
    const draftKey = flow.draftKey;
    if (
      !selectedProject ||
      !draftKey ||
      cloneBlocksStart ||
      !isIncomingShareReady ||
      isImportingShare ||
      isComposerInteractionLocked
    ) {
      return null;
    }
    if (
      environmentConnected &&
      !readEnvironmentScope(selectedProject.environmentId, AuthOrchestrationOperateScope)
    ) {
      return null;
    }
    const draft = getComposerDraftSnapshot(draftKey);
    if (appAtomRegistry.get(composerContextImportsAtom)[draftKey]) return null;
    const modelSelection =
      resolveSelectableModelSelection(
        selectedEnvironmentServerConfig,
        draft.modelSelection ?? null,
        selectedProject.id,
      ) ?? flow.selectedModel;
    const workspaceSelection = flow.resolveWorkspaceSelection(draft.workspaceSelection);
    const workspaceMode = workspaceSelection.mode;
    const selectedBranchName = workspaceSelection.branch;
    const initialMessageText = draft.text.trim();

    if (
      attachmentBlockReason !== null ||
      !modelSelection ||
      (initialMessageText.length === 0 && draft.attachments.length === 0) ||
      flow.submitting ||
      (workspaceMode === "worktree" && flow.isGitRepo && !selectedBranchName)
    ) {
      return null;
    }
    if (
      environmentConnected &&
      isModelSelectionUnavailable(
        selectedEnvironmentServerConfig,
        modelSelection,
        selectedProject.id,
      )
    ) {
      const { title, detail } = describeUnavailableModelSelection(
        selectedEnvironmentServerConfig,
        modelSelection,
        selectedProject.id,
        m,
      );
      Dialog.alert(title, detail);
      return null;
    }
    // Recovery may retain over-cap attachments; block send before uploading a turn the server would reject.
    if (draft.attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      Dialog.alert(
        gt`Too many attachments`,
        gt`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
      );
      return null;
    }

    const contextBlockReason = composerContextSendBlockReason(draft.context, m);
    if (contextBlockReason) {
      Dialog.alert(gt`Too much context`, contextBlockReason);
      return null;
    }
    const strandedThread = threadContextsOutsideEnvironment({
      text: draft.text,
      records: draft.context?.records ?? [],
      environmentId: selectedProject.environmentId,
      linkedEnvironments: flow.linkedEnvironments,
    })[0];
    if (strandedThread) {
      const owner = flow.environments.find(
        (environment) => environment.environmentId === strandedThread.environmentId,
      )?.environmentLabel;
      Dialog.alert(
        gt`Attached thread unavailable`,
        owner === undefined
          ? gt`"${{ title: strandedThread.title }}" is on another machine. Switch back to its machine or remove it from the draft.`
          : gt`"${{ title: strandedThread.title }}" is on another machine. Switch back to ${{ owner }} or remove it from the draft.`,
      );
      return null;
    }

    const selections = draft.multipleModels?.selections ?? [modelSelection];
    if (
      draft.multipleModels &&
      (!flow.supportsMultipleModels ||
        workspaceMode !== "worktree" ||
        selections.some(
          (selection) =>
            !flow.modelOptions.some(
              (option) =>
                sameModel(selection, option.selection) && !option.isUnavailable && !option.isHidden,
            ),
        ))
    ) {
      Dialog.alert(gt`Could not queue task`, gt`Choose available models and a Git project.`);
      return null;
    }
    if (freshSandboxes && draft.context?.records.some((record) => record.kind === "thread")) {
      Dialog.alert(
        gt`Attached thread unavailable`,
        gt`Remove thread references before sending to fresh sandboxes.`,
      );
      return null;
    }
    const message = flow.buildPendingTaskMessage(creationMetadata, {
      currentCheckoutBranch: queuesInsteadOfStarting ? null : flow.currentCheckoutBranchName,
    });
    if (!message?.creation || !selections.length || (freshSandboxes && sandbox.busy)) return null;
    // Snapshot the prompt once. A fresh machine can take minutes to become ready.
    const messages = draft.multipleModels
      ? selections.map((selection, index) => {
          if (index === 0) return { ...message, modelSelection: selection };
          const metadata = makeTurnCommandMetadata();
          return {
            ...message,
            modelSelection: selection,
            threadId: ThreadId.make(metadata.threadId),
            messageId: MessageId.make(metadata.messageId),
            commandId: CommandId.make(metadata.commandId),
            createdAt: metadata.createdAt,
          };
        })
      : [message];
    // Persist locally before clearing or leaving the draft; server setup runs on the thread.
    flow.setSubmitting(true);
    if (freshSandboxes) {
      cancelledFreshSend.current = false;
      const used = new Set([selectedProject.environmentId]);
      for (const [index, item] of messages.entries()) {
        const prepared = await sandbox.prepareFreshTask(item, used);
        if (!prepared || cancelledFreshSend.current) {
          flow.setSubmitting(false);
          if (cancelledFreshSend.current) return null;
          Dialog.alert(
            gt`Sandbox failed`,
            appAtomRegistry.get(sandboxOperationAtom)?.message ?? gt`Could not open the sandbox.`,
          );
          return null;
        }
        used.add(prepared.environmentId);
        messages[index] = prepared;
      }
    }
    const first = messages[0];
    if (!first) {
      flow.setSubmitting(false);
      return null;
    }
    const results = await Promise.all(
      messages.map((item) => settlePromise(() => enqueueThreadOutboxMessage(item))),
    );
    flow.setSubmitting(false);
    const failed = results.find(AsyncResult.isFailure);
    if (failed) {
      if (draft.multipleModels) {
        const remaining = selections.filter((_, index) => results[index]?._tag === "Failure");
        if (remaining[0]) {
          updateComposerDraftSettings(draftKey, {
            modelSelection: remaining[0],
            multipleModels: { ...draft.multipleModels, selections: remaining },
          });
          setCreationMetadata(makeTurnCommandMetadata());
        }
      }
      const error = squashAtomCommandFailure(failed);
      Dialog.alert(
        gt`Could not queue task`,
        errorDisplayMessage(error, m) ?? gt`The task could not be saved to the outbox.`,
      );
      return null;
    }
    for (const targetEnvironmentId of new Set(messages.map((item) => item.environmentId))) {
      void wakeSandboxForSend(targetEnvironmentId, { alertOnFailure: true });
    }
    promptInputRef.current?.blur();
    navigation.dispatch(
      CommonActions.setParams(
        submittedThreadParams(String(first.environmentId), String(first.threadId)),
      ),
    );
    // The composer has moved to the submitted thread; a pick still converting
    // would otherwise resurrect this draft.
    abortComposerDraftOperations(draftKey);
    const draftSnapshot = getComposerDraftSnapshot(draftKey);
    // The queued message owns the attachments now, so the sweep is deferred
    // until the write confirms it.
    clearComposerDraftContent(draftKey, {
      clearModelSelection: true,
      clearWorkspaceSelection: true,
      deferAttachmentCleanup: true,
    });
    // The outbox already holds the task; a kill before the debounced save would bring the draft back.
    void flushComposerDrafts().catch((error) => {
      console.warn("[composer-drafts] failed to persist a sent draft", error);
    });
    scheduleUnusedComposerAttachmentCleanup(draftSnapshot.attachments);
    return first.messageId;
  }

  // Keep the current surface until the local draft selection is ready. Publishing
  // an empty loading surface here flashes between two already-cached threads.
  if (!selectedProject) return null;

  const setupBlockReason =
    isIncomingShareReady && !isImportingShare
      ? cloneBlocksStart
        ? gt`Wait for the project clone to finish.`
        : flow.submitting
          ? gt`Starting the thread…`
          : flow.workspaceMode === "worktree" &&
              (!flow.isGitRepoKnown || (flow.isGitRepo && !flow.selectedBranchName))
            ? gt`Choose a base branch before creating a worktree.`
            : null
      : gt`Wait for shared content to finish importing.`;
  const chooseProject = () => {
    if (isComposerInteractionLocked) {
      return;
    }
    promptInputRef.current?.blur();
    void KeyboardController.dismiss({ animated: true });
    navigation.navigate("NewTaskProject", { incomingShareId: props.incomingShareId });
  };
  const openContextPicker = (
    routeName: "NewTaskBranch" | "NewTaskEnvironment" | "NewTaskRepositories",
    initialTab: "new" | "connections" = "connections",
  ) => {
    if (isComposerInteractionLocked) {
      return;
    }
    promptInputRef.current?.blur();
    void KeyboardController.dismiss({ animated: true });
    if (routeName === "NewTaskEnvironment") navigation.navigate(routeName, { initialTab });
    else navigation.navigate(routeName);
  };

  const environmentControl = (compact = false) => (
    <DraftEnvironmentControl
      compact={compact}
      freshSandboxes={freshSandboxes}
      connected={environmentConnected}
      showsOffline={showsOffline}
      label={selectedEnvironmentLabel}
      machineKind={resolveEnvironmentMachineKind(selectedEnvironmentServerConfig)}
      disabled={isComposerInteractionLocked}
      onChooseEnvironment={() => openContextPicker("NewTaskEnvironment")}
    />
  );
  const shareUnavailableNotice = isIncomingShareUnavailable ? (
    <Text textRole="footnote" className="text-center text-foreground-muted">
      <T>The shared content is no longer in the inbox. You can continue editing this task draft.</T>
    </Text>
  ) : null;
  const headingParts = gt`What should we build in ${{ project: HEADING_PROJECT_SLOT }}?`.split(
    HEADING_PROJECT_SLOT,
  );
  const headingBefore = headingParts[0] ?? "";
  const headingAfter = headingParts[1] ?? "";
  const headingBreak = headingBefore.trimEnd().lastIndexOf(" ");
  const headingFirstLine = headingBreak < 0 ? headingBefore : headingBefore.slice(0, headingBreak);
  const headingLead = headingBreak < 0 ? "" : headingBefore.slice(headingBreak + 1);
  const groupNote = (
    <DraftGroupNote
      draftKey={flow.draftKey}
      sendsToGroup={selectedEnvironmentServerConfig?.settings.threadGroupsEnabled === true}
    />
  );
  const hero = flow.isScratchDraft ? (
    <View className="items-center gap-2 px-6" testID="new-task-hero">
      <Text className="text-center text-2xl font-t3-medium tracking-tight text-foreground">
        <T>What should we work on?</T>
      </Text>
      <View className="flex-row flex-wrap items-center justify-center gap-x-1">
        <ComposerInlineControl
          accessibilityHint={gt`Opens the project picker`}
          accessibilityLabel={gt`No project`}
          chevronDirection="right"
          disabled={isComposerInteractionLocked}
          icon="folder"
          label={gt`No project`}
          onPress={chooseProject}
        />
        {environmentControl()}
      </View>
      {groupNote}
      {shareUnavailableNotice}
    </View>
  ) : (
    <View className="items-center gap-6 px-6" testID="new-task-hero">
      <View className="w-full items-center gap-1.5">
        <Text className="text-center text-2xl font-t3-medium tracking-tight text-foreground">
          {headingFirstLine}
        </Text>
        <View className="max-w-full flex-row items-center justify-center">
          <Text className="text-2xl font-t3-medium tracking-tight text-foreground">
            {headingLead}
          </Text>
          <Pressable
            accessibilityHint={gt`Opens the project picker`}
            accessibilityLabel={selectedProjectLabel ?? selectedProject.title}
            accessibilityRole="button"
            disabled={isComposerInteractionLocked}
            onPress={chooseProject}
            className="min-w-0 max-w-[250px] border-b border-foreground-muted active:opacity-65"
          >
            <Text
              className="text-2xl font-t3-medium tracking-tight text-foreground"
              numberOfLines={1}
            >
              {selectedProjectLabel ?? selectedProject.title}
            </Text>
          </Pressable>
          <Text className="text-2xl font-t3-medium tracking-tight text-foreground">
            {headingAfter}
          </Text>
        </View>
      </View>

      {environmentControl()}
      {groupNote}
      {shareUnavailableNotice}
    </View>
  );
  // The nested hero scroll view does not receive UIKit's automatic navigation inset in split columns.
  const heroViewport = (headerInset: number, bottomInset: number, viewportHeight: number) =>
    viewportHeight < SHORT_DRAFT_VIEWPORT_HEIGHT ? null : (
      <NativeScrollEdgeEffectsContext
        value={{ top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" }}
      >
        <View
          collapsable={false}
          style={{
            position: "absolute",
            top: headerInset,
            bottom: bottomInset,
            left: 0,
            right: 0,
            overflow: "hidden",
          }}
        >
          <ScrollView
            alwaysBounceVertical={false}
            className="flex-1"
            contentInsetAdjustmentBehavior="never"
            contentContainerClassName="grow items-center"
            contentContainerStyle={{ paddingVertical: 24 }}
            keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            style={{ flex: 1 }}
            testID="new-task-hero-scroll"
          >
            <View style={{ flexGrow: 1 }} />
            {hero}
            <View style={{ flexGrow: 2 }} />
          </ScrollView>
        </View>
      </NativeScrollEdgeEffectsContext>
    );

  const contextProjectLabel = flow.isScratchDraft
    ? gt`No project`
    : (selectedProjectLabel ?? selectedProject.title);
  const contextControls = (
    <View className="flex-row items-center gap-1 px-2">
      <View className="min-w-0 shrink">
        <ComposerInlineControl
          accessibilityHint={gt`Opens the project picker`}
          accessibilityLabel={gt`Project: ${{ project: contextProjectLabel }}`}
          chevronDirection="right"
          disabled={isComposerInteractionLocked}
          icon="folder"
          label={contextProjectLabel}
          maxWidth="100%"
          onPress={chooseProject}
        />
      </View>
      <View className="min-w-0 shrink">{environmentControl(true)}</View>
    </View>
  );

  const startsNewWorktree = flow.workspaceMode === "worktree";
  const offersRepositoryChoice =
    startsNewWorktree && (flow.worktreeRepositoryChoices?.length ?? 0) > 0;
  const workspaceControls = (
    <View className="flex-row flex-wrap items-center gap-x-1 px-2">
      <NewTaskWorkspaceControl
        label={workspaceLabel}
        disabled={isComposerInteractionLocked}
        forceWorktree={Boolean(flow.multipleModels)}
        sandbox={sandbox}
        canUseWorktree={flow.isGitRepo || flow.tracksGitRepositories}
        workspaceMode={flow.workspaceMode}
        renderIcon={(size) => (
          <NewTaskWorkspaceIcon
            workspaceMode={flow.workspaceMode}
            worktreePath={flow.selectedWorktreePath}
            size={size}
          />
        )}
        onSetWorkspaceMode={flow.setWorkspaceMode}
        onChooseSandbox={(tab) => openContextPicker("NewTaskEnvironment", tab)}
      />

      {offersRepositoryChoice ? (
        <View className="min-w-0 shrink">
          <ComposerInlineControl
            accessibilityHint={gt`Chooses the repositories the new worktree holds`}
            accessibilityLabel={gt`Repositories in the new worktree: ${{ selection: flow.worktreeRepositorySelection.label }}`}
            chevronDirection="right"
            disabled={isComposerInteractionLocked}
            icon="folder.badge.plus"
            label={flow.worktreeRepositorySelection.label}
            maxWidth="100%"
            onPress={() => {
              flow.refreshWorktreeRepositoryChoices();
              openContextPicker("NewTaskRepositories");
            }}
            {...(flow.worktreeRepositorySelection.needsChoice ? { tone: "warning" as const } : {})}
          />
        </View>
      ) : null}
      {startsNewWorktree && !flow.isGitRepo ? (
        <View className="min-h-8 min-w-0 shrink justify-center px-2">
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            <T>Each repository starts from its own default branch</T>
          </Text>
        </View>
      ) : (
        <View className="min-w-0 shrink">
          <ComposerInlineControl
            accessibilityLabel={
              startsNewWorktree
                ? gt`Base branch: ${{ branch: selectedBranchLabel }}`
                : gt`Branch: ${{ branch: selectedBranchLabel }}`
            }
            chevronDirection="right"
            disabled={isComposerInteractionLocked || !flow.isGitRepo}
            icon="arrow.triangle.branch"
            label={showBranchLoading ? gt`Loading branches…` : selectedBranchLabel}
            maxWidth="100%"
            onPress={() => openContextPicker("NewTaskBranch")}
          />
        </View>
      )}
    </View>
  );

  const draftControls = (viewportHeight: number) => (
    <View className="pb-1">
      {projectClone && projectClone.phase !== "done" && selectedProject ? (
        <View className="px-1 pb-2">
          <ProjectCloneBanner
            clone={projectClone}
            onCancel={() =>
              void runCloneAction(gt`Failed to cancel clone`, () =>
                cancelProjectClone({
                  environmentId: selectedProject.environmentId,
                  input: { projectId: selectedProject.id },
                }),
              )
            }
            onRetry={() =>
              void runCloneAction(gt`Failed to retry clone`, () =>
                retryProjectClone({
                  environmentId: selectedProject.environmentId,
                  input: { projectId: selectedProject.id },
                }),
              )
            }
            onRemove={() => void removeClonedProject()}
          />
        </View>
      ) : null}
      {viewportHeight < SHORT_DRAFT_VIEWPORT_HEIGHT ? contextControls : null}
      {creatingFreshSandbox ? (
        <Pressable
          accessibilityRole="button"
          className="mx-4 min-h-11 flex-row items-center gap-2 active:opacity-70"
          onPress={() => {
            cancelledFreshSend.current = true;
            cancelSandboxOperation();
          }}
        >
          <AppActivityIndicator size="small" />
          <Text className="flex-1 text-sm text-foreground-muted">{operation.message}</Text>
          <Text className="text-sm text-foreground">
            <T>Cancel</T>
          </Text>
        </Pressable>
      ) : null}
      {flow.canChooseWorkspace ? (
        workspaceControls
      ) : flow.isScratchDraft ? (
        <View className="flex-row items-center px-2">
          <NewTaskSandboxControl
            disabled={isComposerInteractionLocked}
            onPress={() => openContextPicker("NewTaskEnvironment", "new")}
          />
        </View>
      ) : null}
    </View>
  );

  if (!flow.selectedModel) {
    return (
      <ThreadScreenFallback header={<AppBar title={gt`New thread`} onBack={goBack} />}>
        <KeyboardStickyView pointerEvents="box-none" style={{ flex: 1 }}>
          <View pointerEvents="box-none" className="flex-1 justify-end gap-3 p-4">
            {environmentControl()}
            <Text className="text-foreground-muted">
              {environmentConnected && selectedEnvironmentServerConfig ? (
                <T>
                  Your draft is saved on this device. <Var>{selectedEnvironmentLabel}</Var> has no
                  model available. Install or sign in to a provider there to choose one.
                </T>
              ) : (
                <T>
                  Your draft is saved on this device. Connect to an environment to choose its first
                  model.
                </T>
              )}
            </Text>
            <ComposerEditor
              draftKey={flow.draftKey}
              value={flow.prompt}
              onChangeText={flow.setPrompt}
              placeholder={gt`Ask anything`}
              multiline
              style={{ minHeight: 64 }}
            />
          </View>
        </KeyboardStickyView>
      </ThreadScreenFallback>
    );
  }
  const thread = draftThreadShell(
    {
      environmentId: selectedProject.environmentId,
      projectId: selectedProject.id,
      threadId: ThreadId.make(creationMetadata.threadId),
      modelSelection: flow.selectedModel,
      runtimeMode: flow.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: flow.selectedBranchName,
      worktreePath: flow.selectedWorktreePath,
      createdAt: creationMetadata.createdAt,
    },
    m,
  );
  return (
    <>
      <ThreadScreenBinding
        environmentId={selectedProject.environmentId}
        header={
          <DraftThreadHeader thread={thread} project={selectedProject} cwd={flow.workspaceCwd} />
        }
        draftMode={{
          content: heroViewport,
          controls: draftControls,
          editorRef: promptInputRef,
          sendBlockedReason: setupBlockReason,
          interactionLocked: isComposerInteractionLocked,
        }}
        canOperateThread={canOperate}
        selectedThread={thread}
        selectedThreadDetailRef={null}
        contentPresentation={{ kind: "ready" }}
        screenTone={connectionTone(
          connectionState,
          environmentRuntime?.connectionAwaitingApproval === true,
          m,
        )}
        connectionError={
          environmentRuntime ? runtimeConnectionErrorText(environmentRuntime, m) : null
        }
        environmentLabel={selectedEnvironmentLabel}
        feedbackSubmissions={[]}
        onDismissFeedback={() => {}}
        selectedThreadFeed={[]}
        activityRun={null}
        activeWorkStartedAt={null}
        isCompacting={false}
        creationState={null}
        activePendingApproval={null}
        activePendingApprovals={[]}
        respondingApprovalId={null}
        activePendingUserInput={null}
        activePendingUserInputDrafts={{}}
        activePendingUserInputAnswers={null}
        respondingUserInputId={null}
        connectionStateLabel={connectionState}
        activeThreadBusy={false}
        canStopThread={false}
        queuedRunEdit={null}
        composerDraftKey={flow.draftKey}
        followUpBehavior="queue"
        canSteerActiveTurn={false}
        isSavingQueuedEdit={false}
        onCancelQueuedRunEdit={() => {}}
        onRemoveQueuedEditAttachment={() => {}}
        projectWorkspaceRoot={selectedProject.workspaceRoot}
        threadCwd={flow.workspaceCwd}
        selectedThreadQueueCount={0}
        queuedMessages={[]}
        dispatchingMessageId={null}
        serverConfig={selectedEnvironmentServerConfig}
        usesAutomaticContentInsets
        onOpenConnectionEditor={() => navigation.navigate("Connections")}
        onChangeDraftMessage={changeDraft}
        onPickDraftMedia={handlePickMedia}
        onPickDraftFiles={handlePickFiles}
        onNativePasteImages={handleNativePasteImages}
        onNativePasteText={handleNativePasteText}
        onRemoveDraftImage={flow.removeAttachment}
        onStopThread={() => {}}
        onResumeQueue={null}
        onSendMessage={handleStart}
        offersSideChat={false}
        onSendCommand={async () => null}
        onReconnectEnvironment={() => onReconnectEnvironment(selectedProject.environmentId)}
        canSwitchThreadProvider
        onRespondToApproval={async () => {}}
        onSelectUserInputOption={() => {}}
        onChangeUserInputCustomAnswer={() => {}}
        onSubmitUserInput={async () => {}}
        onDismissUserInput={async () => {}}
      />
    </>
  );
}
