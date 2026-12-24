import { useAtomValue } from "@effect/atom-react";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  offersClientThreadHandoff,
  threadCanStartHandoff,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { resolveEnvironmentMachineKind, type ServerProvider } from "@t3tools/contracts/server";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg, mSource } from "gt-react";

import { openAddProjectToMachine } from "../components/AddProjectToMachineDialog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { resolveSandboxModelSelection } from "../components/chat/useSandboxDispatch.logic";
import { toastManager } from "../components/ui/toast";
import { stackedThreadToast } from "../components/ui/toastHelpers";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { attachmentEnvironment } from "./attachments";
import { readProject, readProjects, readThreadShell } from "./entities";
import {
  readEnvironment,
  readEnvironmentProviders,
  readPrimaryEnvironmentId,
} from "./environments";
import { environmentPresentations } from "./presentation";
import {
  connectAndPrepareSandboxEnvironment,
  isDeletedSandboxEnvironment,
  isSandboxCancelledError,
  readCachedSandboxStatus,
  readSandboxDefaultProfileOverride,
  readSandboxEnvironmentIds,
  readSandboxHostEnvironmentId,
  resolveWakeableSandboxForEnvironmentAsync,
  SandboxCancelledError,
  streamSandboxEnsure,
  waitForSandboxProvidersSettled,
  wakeExistingSandboxEnvironment,
  shownSandboxName,
} from "./sandbox";
import {
  readEnvironmentScope,
  readEnvironmentScopeDenied,
  readPreparedConnection,
} from "./session";
import { readCanMoveThreads, threadHandoffEnvironment } from "./threadHandoff";
import {
  IDLE_THREAD_MOVE_STATE,
  isThreadMoveBusy,
  resolveActiveThreadMoveTargets,
  type ThreadMoveCandidateEnvironment,
  type ThreadMoveEnvironmentTargetInput,
  type ThreadMoveNewSandboxTargetInput,
  type ThreadMoveRetryInput,
  type ThreadMoveState,
} from "./threadMove.logic";
import { environmentThreadDetails } from "./threads";
import type { MessageResolver } from "../i18n/messages";

const MAX_LOG_LINES = 80;

interface ThreadMoveRouterBridge {
  readonly openThread: (threadRef: ScopedThreadRef) => void;
  readonly readCurrentThreadRef: () => ScopedThreadRef | null;
}

let routerBridge: ThreadMoveRouterBridge | null = null;

export function registerThreadMoveRouter(bridge: ThreadMoveRouterBridge): void {
  routerBridge = bridge;
}

const threadMoveStatesMapAtom = Atom.make<ReadonlyMap<string, ThreadMoveState>>(new Map()).pipe(
  Atom.withLabel("web:thread-move:states"),
);

const IDLE_THREAD_MOVE_ATOM = Atom.make(IDLE_THREAD_MOVE_STATE).pipe(
  Atom.withLabel("web:thread-move:idle"),
);

const threadMoveStateAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => get(threadMoveStatesMapAtom).get(key) ?? IDLE_THREAD_MOVE_STATE).pipe(
    Atom.withLabel(`web:thread-move:state:${key}`),
  ),
);

const activeControllers = new Map<string, AbortController>();

function updateThreadMoveState(
  threadKey: string,
  updater: ThreadMoveState | ((previous: ThreadMoveState) => ThreadMoveState),
): void {
  const current = appAtomRegistry.get(threadMoveStatesMapAtom);
  const previous = current.get(threadKey) ?? IDLE_THREAD_MOVE_STATE;
  const nextState = typeof updater === "function" ? updater(previous) : updater;
  if (nextState === previous) return;
  const next = new Map(current);
  if (nextState === IDLE_THREAD_MOVE_STATE) {
    next.delete(threadKey);
  } else {
    next.set(threadKey, nextState);
  }
  appAtomRegistry.set(threadMoveStatesMapAtom, next);
}

function appendMoveLogLine(
  logs: ReadonlyArray<string>,
  line: string | undefined,
): ReadonlyArray<string> {
  if (!line) return logs;
  const normalized = line.trimEnd();
  if (normalized === "" || logs.at(-1) === normalized) return logs;
  if (logs.length >= MAX_LOG_LINES) {
    return [...logs.slice(logs.length - MAX_LOG_LINES + 1), normalized];
  }
  return [...logs, normalized];
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new SandboxCancelledError({});
  }
}

function isMoveCancelled(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || isSandboxCancelledError(error)) return true;
  return error instanceof Error && error.name === "AbortError";
}

function isViewingThread(threadRef: ScopedThreadRef): boolean {
  const current = routerBridge?.readCurrentThreadRef() ?? null;
  return (
    current !== null &&
    current.environmentId === threadRef.environmentId &&
    current.threadId === threadRef.threadId
  );
}

function openTargetThread(
  threadRef: ScopedThreadRef,
  fallbackOpenThread?: (threadRef: ScopedThreadRef) => void,
): void {
  if (fallbackOpenThread) {
    fallbackOpenThread(threadRef);
    return;
  }
  routerBridge?.openThread(threadRef);
}

function resolveDestinationModelSelection(input: {
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetProviders: ReadonlyArray<ServerProvider>;
  readonly sourceSelection: ModelSelection;
  readonly preferredDriver?: ProviderDriverKind | undefined;
}): {
  readonly modelSelection: ModelSelection;
  readonly modelFellBack: boolean;
} {
  const { targetProviders, sourceSelection, preferredDriver } = input;
  if (targetProviders.length === 0) {
    return { modelSelection: sourceSelection, modelFellBack: false };
  }
  const exactProvider = targetProviders.find(
    (provider) => provider.instanceId === sourceSelection.instanceId,
  );
  if (
    exactProvider &&
    exactProvider.enabled &&
    exactProvider.installed &&
    exactProvider.status !== "error" &&
    exactProvider.auth.status !== "unauthenticated" &&
    (exactProvider.models.length === 0 ||
      exactProvider.models.some((model) => model.slug === sourceSelection.model))
  ) {
    return { modelSelection: sourceSelection, modelFellBack: false };
  }

  const resolvedPreferredDriver =
    preferredDriver ?? exactProvider?.driver ?? targetProviders[0]!.driver;
  const sandboxResolved = resolveSandboxModelSelection({
    providers: targetProviders,
    preferredSelection: sourceSelection,
    preferredDriver: resolvedPreferredDriver,
    rawMessageText: "",
    defaultOutgoingText: "",
  });
  if (sandboxResolved.ok) {
    const modelFellBack =
      sandboxResolved.selection.instanceId !== sourceSelection.instanceId ||
      sandboxResolved.selection.model !== sourceSelection.model;
    return { modelSelection: sandboxResolved.selection, modelFellBack };
  }

  return { modelSelection: sourceSelection, modelFellBack: false };
}

function readSourceThreadDetails(threadRef: ScopedThreadRef) {
  const detail = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef))
    ?.projection.thread;
  const shell = readThreadShell(threadRef);
  const projectId = detail?.projectId ?? shell?.projectId ?? null;
  const modelSelection = detail?.modelSelection ?? shell?.modelSelection ?? null;
  const project =
    projectId === null ? null : readProject(scopeProjectRef(threadRef.environmentId, projectId));
  return { detail, shell, projectId, modelSelection, project };
}

function assertEnvironmentSupportsThreadMove(
  m: MessageResolver,
  environmentId: EnvironmentId,
  preferredLabel?: string,
): void {
  const environment = readEnvironment(environmentId);
  const label = preferredLabel?.trim() || environment?.label?.trim() || "";
  if (!environment || environment.connection.phase !== "connected" || !environment.serverConfig) {
    throw new Error(
      label
        ? m(msg`Connect to ${{ environment: label }} to move threads.`)
        : m(msg("Connect to this environment to move threads.")),
    );
  }
  if (!offersClientThreadHandoff(environment.serverConfig)) {
    const version = environment.serverConfig.environment.serverVersion;
    if (label) {
      throw new Error(
        version
          ? m(msg`Update ${{ environment: label }} (${{ version }}) to move threads.`)
          : m(msg`Update ${{ environment: label }} to move threads.`),
      );
    }
    throw new Error(
      version
        ? m(msg`Update this environment (${{ version }}) to move threads.`)
        : m(msg("Update this environment to move threads.")),
    );
  }
}

async function runTransferPipeline(input: {
  readonly threadRef: ScopedThreadRef;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetLabel: string;
  readonly targetDisplayLabel: string;
  readonly targetProjectId: ProjectId;
  readonly targetModelSelection: ModelSelection;
  readonly modelFellBack: boolean;
  readonly signal: AbortSignal;
  readonly onOpenThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}): Promise<boolean> {
  const {
    threadRef,
    targetEnvironmentId,
    targetLabel,
    targetDisplayLabel,
    targetProjectId,
    targetModelSelection,
    modelFellBack,
    signal,
    onOpenThread,
  } = input;
  const threadKey = scopedThreadKey(threadRef);
  const m = await getMessages();

  let exportedHandoffId: string | null = null;
  let sourceBundleAttachmentId: string | null = null;
  let targetUploadedAttachmentId: string | null = null;
  let importCompleted = false;

  try {
    throwIfAborted(signal);
    assertEnvironmentSupportsThreadMove(m, threadRef.environmentId);
    assertEnvironmentSupportsThreadMove(m, targetEnvironmentId, targetDisplayLabel);
    updateThreadMoveState(threadKey, (previous) => ({
      ...previous,
      phase: "exporting",
      stageDetail: m(msg("Exporting thread & workspace…")),
      canCancel: true,
    }));

    const exportExit = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.exportThread,
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          targetEnvironmentId,
          targetLabel,
        },
      },
      { label: "thread-move:export", reportFailure: false, reportDefect: false },
    );
    if (exportExit._tag !== "Success") {
      throw squashAtomCommandFailure(exportExit);
    }
    const exported = exportExit.value;
    exportedHandoffId = exported.handoffId;
    sourceBundleAttachmentId = exported.bundle?.attachmentId ?? null;

    throwIfAborted(signal);

    if (exported.bundle) {
      updateThreadMoveState(threadKey, (previous) => ({
        ...previous,
        phase: "transferring",
        stageDetail: m(msg("Transferring workspace…")),
        canCancel: true,
      }));

      const sourceConnection = readPreparedConnection(threadRef.environmentId);
      const targetConnection = readPreparedConnection(targetEnvironmentId);
      if (!sourceConnection || !targetConnection) {
        throw new Error(m(msg("Connect to both the source and destination environments.")));
      }

      const downloadUrl = resolveAssetUrl(
        sourceConnection.httpBaseUrl,
        exported.bundle.downloadRelativeUrl,
      );
      if (!downloadUrl) {
        throw new Error(m(msg("Failed to resolve source workspace download URL.")));
      }
      const downloadResponse = await fetch(downloadUrl, { signal });
      if (!downloadResponse.ok) {
        throw new Error(
          m(msg`Failed to download workspace bundle (${{ status: downloadResponse.status }}).`),
        );
      }
      const bundleBytes = new Uint8Array(await downloadResponse.arrayBuffer());
      throwIfAborted(signal);

      const uploadMintExit = await runAtomCommand(
        appAtomRegistry,
        attachmentEnvironment.createUploadUrl,
        {
          environmentId: targetEnvironmentId,
          input: {
            type: "file",
            name: `${exported.bundle.snapshot.slice(0, 12)}.bundle`,
            mimeType: "application/x-git-bundle",
            sizeBytes: bundleBytes.byteLength,
          },
        },
        { label: "thread-move:mint-upload", reportFailure: false, reportDefect: false },
      );
      if (uploadMintExit._tag !== "Success") {
        throw squashAtomCommandFailure(uploadMintExit);
      }
      const minted = uploadMintExit.value;
      targetUploadedAttachmentId = minted.attachmentId;

      const uploadUrl = resolveAssetUrl(targetConnection.httpBaseUrl, minted.relativeUrl);
      if (!uploadUrl) {
        throw new Error(m(msg("Failed to resolve destination workspace upload URL.")));
      }
      const uploadResponse = await fetch(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-git-bundle" },
        body: bundleBytes,
        signal,
      });
      if (!uploadResponse.ok) {
        throw new Error(
          m(msg`Failed to upload workspace bundle (${{ status: uploadResponse.status }}).`),
        );
      }
    }

    throwIfAborted(signal);
    updateThreadMoveState(threadKey, (previous) => ({
      ...previous,
      phase: "importing",
      stageDetail: m(msg`Creating thread on ${{ target: targetDisplayLabel }}…`),
      canCancel: false,
    }));

    const importExit = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.importThread,
      {
        environmentId: targetEnvironmentId,
        input: {
          source: {
            environmentId: exported.sourceEnvironmentId,
            threadId: exported.threadId,
            handoffId: exported.handoffId,
          },
          projectId: targetProjectId,
          title: exported.title,
          ...(exported.group ? { group: exported.group } : {}),
          modelSelection: targetModelSelection,
          runtimeMode: exported.runtimeMode,
          interactionMode: exported.interactionMode,
          messages: exported.messages,
          ...(exported.subagentBranches ? { subagentBranches: exported.subagentBranches } : {}),
          ...(targetUploadedAttachmentId && exported.bundle
            ? {
                bundle: {
                  attachmentId: targetUploadedAttachmentId,
                  branch: exported.bundle.branch,
                  tip: exported.bundle.tip,
                  snapshot: exported.bundle.snapshot,
                },
              }
            : {}),
          branchConflict: "fallback",
        },
      },
      { label: "thread-move:import", reportFailure: false, reportDefect: false },
    );
    if (importExit._tag !== "Success") {
      throw squashAtomCommandFailure(importExit);
    }
    const imported = importExit.value;
    importCompleted = true;
    targetUploadedAttachmentId = null;

    updateThreadMoveState(threadKey, (previous) => ({
      ...previous,
      phase: "finalizing",
      stageDetail: m(msg("Finishing move…")),
      canCancel: false,
    }));

    const completeExit = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.completeExport,
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          handoffId: exported.handoffId,
          ...(sourceBundleAttachmentId ? { bundleAttachmentId: sourceBundleAttachmentId } : {}),
          outcome: {
            type: "departed",
            targetEnvironmentId,
            targetLabel,
            targetThreadId: imported.threadId,
          },
        },
      },
      { label: "thread-move:complete", reportFailure: false, reportDefect: false },
    );
    if (completeExit._tag !== "Success" && !isAtomCommandInterrupted(completeExit)) {
      console.warn(
        "Moved thread created on destination, but source finalization failed:",
        squashAtomCommandFailure(completeExit),
      );
    }

    updateThreadMoveState(threadKey, IDLE_THREAD_MOVE_STATE);

    const newThreadRef = scopeThreadRef(targetEnvironmentId, imported.threadId);
    if (isViewingThread(threadRef)) {
      openTargetThread(newThreadRef, onOpenThread);
    } else {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: m(msg`Moved thread to ${{ target: targetDisplayLabel }}`),
          actionProps: {
            children: m(msg("Open")),
            onClick: () => openTargetThread(newThreadRef, onOpenThread),
          },
        }),
      );
    }

    const landedBranch = imported.branch;
    const sourceBranch = exported.bundle?.branch ?? null;
    const branchFellBack =
      sourceBranch !== null && landedBranch !== null && landedBranch !== sourceBranch;
    if (branchFellBack && modelFellBack) {
      toastManager.add({
        type: "info",
        title: m(msg("Adjusted branch and model for destination")),
        description: m(
          msg`Created branch ${{ branch: landedBranch }} (because ${{ original: sourceBranch }} was unavailable) and switched to ${{ model: targetModelSelection.model }}.`,
        ),
      });
    } else if (branchFellBack) {
      toastManager.add({
        type: "info",
        title: m(msg`Created branch ${{ branch: landedBranch }}`),
        description: m(
          msg`${{ original: sourceBranch }} was already checked out or diverged on ${{ target: targetDisplayLabel }}.`,
        ),
      });
    } else if (modelFellBack) {
      toastManager.add({
        type: "info",
        title: m(msg`Switched model to ${{ model: targetModelSelection.model }}`),
        description: m(
          msg`The original model was unavailable on ${{ target: targetDisplayLabel }}.`,
        ),
      });
    }
    return true;
  } catch (error) {
    if (!importCompleted) {
      if (exportedHandoffId !== null) {
        void runAtomCommand(
          appAtomRegistry,
          threadHandoffEnvironment.completeExport,
          {
            environmentId: threadRef.environmentId,
            input: {
              threadId: threadRef.threadId,
              handoffId: exportedHandoffId,
              ...(sourceBundleAttachmentId ? { bundleAttachmentId: sourceBundleAttachmentId } : {}),
              outcome: { type: "cancelled" },
            },
          },
          { label: "thread-move:rollback", reportFailure: false, reportDefect: false },
        );
      }
      if (targetUploadedAttachmentId !== null) {
        void runAtomCommand(
          appAtomRegistry,
          attachmentEnvironment.remove,
          {
            environmentId: targetEnvironmentId,
            input: { attachmentId: targetUploadedAttachmentId },
          },
          { label: "thread-move:cleanup-upload", reportFailure: false, reportDefect: false },
        );
      }
    }
    throw error;
  }
}

async function runNewSandboxMove(
  input: MoveThreadToNewSandboxInput,
  controller: AbortController,
): Promise<boolean> {
  const { threadRef, sandboxHostEnvironmentId, profile, repo, preferredProvider, onOpenThread } =
    input;
  const m = await getMessages();
  const threadKey = scopedThreadKey(threadRef);
  const { modelSelection, project } = readSourceThreadDetails(threadRef);
  if (!modelSelection) {
    throw new Error(m(msg("Thread details are still loading.")));
  }

  updateThreadMoveState(threadKey, {
    ...IDLE_THREAD_MOVE_STATE,
    phase: "preparing-destination",
    stageDetail: m(msg("Creating new sandbox…")),
    targetLabel: m(msg("New sandbox")),
    canCancel: true,
    retryInput: {
      kind: "new-sandbox",
      input: {
        threadRef,
        sandboxHostEnvironmentId,
        ...(profile !== undefined ? { profile } : {}),
        ...(repo !== undefined ? { repo } : {}),
        ...(preferredProvider !== undefined ? { preferredProvider } : {}),
      },
    },
  });

  // Do not pass `branch` when creating a move sandbox: local branches may be unpushed, and the
  // exported Git bundle brings the branch tip and uncommitted workspace changes.
  const ensured = await streamSandboxEnsure({
    environmentId: sandboxHostEnvironmentId,
    rpcInput: {
      mode: "new",
      ...(profile ? { profile } : {}),
      ...(repo ? { repo } : {}),
    },
    signal: controller.signal,
    onEvent: (event) => {
      if (controller.signal.aborted) return;
      updateThreadMoveState(threadKey, (previous) => ({
        ...previous,
        phase: "preparing-destination",
        stageDetail: event.message || previous.stageDetail,
        sandboxName: event.sandboxName ?? previous.sandboxName,
        logs: appendMoveLogLine(previous.logs, event.logLine),
      }));
    },
  });

  throwIfAborted(controller.signal);
  if (!ensured.sandboxName || !ensured.connection) {
    throw new Error(ensured.message || m(msg("Sandbox did not return connection details.")));
  }

  const sandboxLabel = ensured.sandboxName;
  const sandboxDisplayLabel = shownSandboxName(sandboxLabel);
  updateThreadMoveState(threadKey, (previous) => ({
    ...previous,
    targetLabel: sandboxDisplayLabel,
    sandboxName: sandboxLabel,
  }));

  const prepared = await connectAndPrepareSandboxEnvironment({
    connection: ensured.connection,
    sandboxName: sandboxLabel,
    sourceEnvironmentId: threadRef.environmentId,
    sourceProject: project,
    signal: controller.signal,
    onStage: (_stage, message) => {
      if (controller.signal.aborted) return;
      updateThreadMoveState(threadKey, (previous) => ({
        ...previous,
        phase: "preparing-destination",
        stageDetail: message,
      }));
    },
  });

  throwIfAborted(controller.signal);
  updateThreadMoveState(threadKey, (previous) => ({
    ...previous,
    targetEnvironmentId: prepared.environmentId,
  }));

  const targetProviders = await waitForSandboxProvidersSettled(
    prepared.environmentId,
    controller.signal,
    preferredProvider ? { preferredDriver: preferredProvider } : undefined,
  );
  const { modelSelection: targetModelSelection, modelFellBack } = resolveDestinationModelSelection({
    targetEnvironmentId: prepared.environmentId,
    targetProviders,
    sourceSelection: modelSelection,
    preferredDriver: preferredProvider,
  });

  return await runTransferPipeline({
    threadRef,
    targetEnvironmentId: prepared.environmentId,
    targetLabel: sandboxLabel,
    targetDisplayLabel: sandboxDisplayLabel,
    targetProjectId: prepared.project.id,
    targetModelSelection,
    modelFellBack,
    signal: controller.signal,
    onOpenThread,
  });
}

async function runEnvironmentMove(
  input: MoveThreadToEnvironmentInput,
  controller: AbortController,
): Promise<boolean> {
  const {
    threadRef,
    targetEnvironmentId,
    targetLabel,
    targetProjectId,
    preferredProvider,
    onOpenThread,
  } = input;
  const m = await getMessages();
  if (targetProjectId === null) {
    throw new Error(m(msg("Add this project to the destination machine first.")));
  }
  const threadKey = scopedThreadKey(threadRef);
  const { modelSelection } = readSourceThreadDetails(threadRef);
  if (!modelSelection) {
    throw new Error(m(msg("Thread details are still loading.")));
  }

  updateThreadMoveState(threadKey, {
    ...IDLE_THREAD_MOVE_STATE,
    phase: "preparing-destination",
    stageDetail: m(msg`Preparing move to ${{ target: targetLabel }}…`),
    targetLabel,
    targetEnvironmentId,
    canCancel: true,
    retryInput: {
      kind: "environment",
      input: {
        threadRef,
        targetEnvironmentId,
        targetLabel,
        targetProjectId,
        ...(preferredProvider !== undefined ? { preferredProvider } : {}),
      },
    },
  });

  const wakeable = await resolveWakeableSandboxForEnvironmentAsync(threadRef.environmentId, {
    refreshStatus: true,
  });
  throwIfAborted(controller.signal);

  const sourceEnv = readEnvironment(threadRef.environmentId);
  if (wakeable !== null && sourceEnv?.connection.phase !== "connected") {
    updateThreadMoveState(threadKey, (previous) => ({
      ...previous,
      stageDetail: m(msg`Waking ${{ sandbox: shownSandboxName(wakeable.sandboxName) }}…`),
      sandboxName: wakeable.sandboxName,
    }));
    await wakeExistingSandboxEnvironment({
      hostEnvironmentId: wakeable.hostEnvironmentId,
      sandboxName: wakeable.sandboxName,
      sandboxProfile: wakeable.sandboxProfile,
      sandboxEnvironmentId: threadRef.environmentId,
      waitForProviders: false,
      signal: controller.signal,
      onEvent: (event) => {
        if (controller.signal.aborted) return;
        updateThreadMoveState(threadKey, (previous) => ({
          ...previous,
          stageDetail: event.message || previous.stageDetail,
          logs: appendMoveLogLine(previous.logs, event.logLine),
        }));
      },
      onStage: (_stage, message) => {
        if (controller.signal.aborted) return;
        updateThreadMoveState(threadKey, (previous) => ({
          ...previous,
          stageDetail: message,
        }));
      },
    });
  }

  throwIfAborted(controller.signal);
  const targetProviders = readEnvironmentProviders(targetEnvironmentId) ?? [];
  const { modelSelection: targetModelSelection, modelFellBack } = resolveDestinationModelSelection({
    targetEnvironmentId,
    targetProviders,
    sourceSelection: modelSelection,
    preferredDriver: preferredProvider,
  });

  return await runTransferPipeline({
    threadRef,
    targetEnvironmentId,
    targetLabel,
    targetDisplayLabel: targetLabel,
    targetProjectId,
    targetModelSelection,
    modelFellBack,
    signal: controller.signal,
    onOpenThread,
  });
}

async function runWithThreadMoveController(
  threadRef: ScopedThreadRef,
  retryInput: ThreadMoveRetryInput,
  runner: (controller: AbortController) => Promise<boolean>,
): Promise<boolean> {
  const threadKey = scopedThreadKey(threadRef);
  if (activeControllers.has(threadKey) || isThreadMoveBusy(readThreadMoveState(threadRef))) {
    return false;
  }
  const controller = new AbortController();
  activeControllers.set(threadKey, controller);
  try {
    return await runner(controller);
  } catch (error) {
    if (isMoveCancelled(error, controller.signal)) {
      updateThreadMoveState(threadKey, IDLE_THREAD_MOVE_STATE);
      return false;
    }
    const m = await getMessages();
    const message = thrownErrorMessage(error, m) ?? m(msg("Could not move thread."));
    updateThreadMoveState(threadKey, (previous) => ({
      ...previous,
      phase: "error",
      stageDetail: null,
      errorMessage: message,
      canCancel: false,
      retryInput,
    }));
    return false;
  } finally {
    if (activeControllers.get(threadKey) === controller) {
      activeControllers.delete(threadKey);
    }
  }
}

export interface MoveThreadToNewSandboxInput extends ThreadMoveNewSandboxTargetInput {
  readonly onOpenThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

export interface MoveThreadToEnvironmentInput extends ThreadMoveEnvironmentTargetInput {
  readonly onOpenThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

export function useThreadMoveState(threadRef: ScopedThreadRef | null): ThreadMoveState {
  return useAtomValue(
    threadRef === null
      ? IDLE_THREAD_MOVE_ATOM
      : threadMoveStateAtomFamily(scopedThreadKey(threadRef)),
  );
}

function readThreadMoveState(threadRef: ScopedThreadRef): ThreadMoveState {
  return appAtomRegistry.get(threadMoveStateAtomFamily(scopedThreadKey(threadRef)));
}

export function cancelThreadMove(threadRef: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(threadRef);
  const controller = activeControllers.get(threadKey);
  controller?.abort();
}

export function dismissThreadMoveError(threadRef: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(threadRef);
  if (readThreadMoveState(threadRef).phase === "error") {
    updateThreadMoveState(threadKey, IDLE_THREAD_MOVE_STATE);
  }
}

export function moveThreadToNewSandbox(input: MoveThreadToNewSandboxInput): Promise<boolean> {
  const retryInput: ThreadMoveRetryInput = {
    kind: "new-sandbox",
    input: {
      threadRef: input.threadRef,
      sandboxHostEnvironmentId: input.sandboxHostEnvironmentId,
      ...(input.profile !== undefined ? { profile: input.profile } : {}),
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      ...(input.preferredProvider !== undefined
        ? { preferredProvider: input.preferredProvider }
        : {}),
    },
  };
  return runWithThreadMoveController(input.threadRef, retryInput, (controller) =>
    runNewSandboxMove(input, controller),
  );
}

export function moveThreadToEnvironment(input: MoveThreadToEnvironmentInput): Promise<boolean> {
  if (input.targetProjectId === null) {
    const { projectId } = readSourceThreadDetails(input.threadRef);
    if (projectId === null) return Promise.resolve(false);
    openAddProjectToMachine({
      projectRef: scopeProjectRef(input.threadRef.environmentId, projectId),
      targetEnvironmentId: input.targetEnvironmentId,
      onReady: (target) => {
        void moveThreadToEnvironment({
          ...input,
          targetProjectId: target.projectId,
        });
      },
    });
    return Promise.resolve(false);
  }

  const retryInput: ThreadMoveRetryInput = {
    kind: "environment",
    input: {
      threadRef: input.threadRef,
      targetEnvironmentId: input.targetEnvironmentId,
      targetLabel: input.targetLabel,
      targetProjectId: input.targetProjectId,
      ...(input.preferredProvider !== undefined
        ? { preferredProvider: input.preferredProvider }
        : {}),
    },
  };
  return runWithThreadMoveController(input.threadRef, retryInput, (controller) =>
    runEnvironmentMove(input, controller),
  );
}

export function retryThreadMove(
  threadRef: ScopedThreadRef,
  onOpenThread?: (threadRef: ScopedThreadRef) => void,
): Promise<boolean> {
  const state = readThreadMoveState(threadRef);
  if (!state.retryInput) return Promise.resolve(false);
  if (state.retryInput.kind === "new-sandbox") {
    return moveThreadToNewSandbox({ ...state.retryInput.input, onOpenThread });
  }
  return moveThreadToEnvironment({ ...state.retryInput.input, onOpenThread });
}

export interface QuickThreadMoveActions {
  readonly canMoveToNewSandbox: boolean;
  readonly canMoveToLocal: boolean;
  readonly moveToLocalLabel: string | undefined;
  readonly moveToNewSandbox: () => void;
  readonly moveToLocal: () => void;
}

const NOOP = () => {};

const EMPTY_QUICK_MOVE_ACTIONS: QuickThreadMoveActions = {
  canMoveToNewSandbox: false,
  canMoveToLocal: false,
  moveToLocalLabel: undefined,
  moveToNewSandbox: NOOP,
  moveToLocal: NOOP,
};

export function readQuickThreadMoveActions(
  threadRef: ScopedThreadRef,
  resolve: MessageResolver = mSource,
): QuickThreadMoveActions {
  const shell = readThreadShell(threadRef);
  if (!shell || shell.archivedAt !== null || shell.deletedAt !== null) {
    return EMPTY_QUICK_MOVE_ACTIONS;
  }
  if (shell.lineage.relationshipToParent === "subagent") {
    return EMPTY_QUICK_MOVE_ACTIONS;
  }

  const project = readProject(scopeProjectRef(threadRef.environmentId, shell.projectId));
  const detail = appAtomRegistry.get(
    environmentThreadDetails.quietThreadAtom(threadRef),
  )?.projection;
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const primaryEnvironmentId = readPrimaryEnvironmentId();
  const sandboxIds = readSandboxEnvironmentIds();
  const isSandboxSource = sandboxIds.has(threadRef.environmentId);
  const sourcePresentation = presentations.get(threadRef.environmentId) ?? null;
  const sandboxHostEnvId = readSandboxHostEnvironmentId(
    isSandboxSource ? threadRef.environmentId : null,
  );
  const sandboxHostPresentation =
    sandboxHostEnvId === null ? null : (presentations.get(sandboxHostEnvId) ?? null);
  const sandboxStatus = readCachedSandboxStatus(sandboxHostEnvId);
  const groupingSettings = selectProjectGroupingSettings(getClientSettings());
  const sourceLogicalKey = project
    ? deriveLogicalProjectKeyFromSettings(project, groupingSettings)
    : null;
  const allProjects = readProjects();
  const projectRepoUrl =
    project?.repositoryIdentity?.origin?.remoteUrl ??
    project?.repositoryIdentity?.locator.remoteUrl ??
    project?.repositoryIdentity?.webUrl;
  const hasRemote = Boolean(
    project?.repositoryIdentity?.origin?.remoteUrl ??
    project?.repositoryIdentity?.locator.remoteUrl,
  );

  const availableEnvironments: Array<ThreadMoveCandidateEnvironment> = [];
  for (const [envId, presentation] of presentations) {
    const matchingProject =
      sourceLogicalKey === null
        ? null
        : (allProjects.find(
            (candidate) =>
              candidate.environmentId === envId &&
              deriveLogicalProjectKeyFromSettings(candidate, groupingSettings) === sourceLogicalKey,
          ) ?? null);
    const canAddProject =
      matchingProject === null &&
      hasRemote &&
      readEnvironmentScope(envId, AuthSourceControlWriteScope) &&
      canCreateProjectInEnvironment(presentation.connection.phase);
    if (matchingProject === null && !canAddProject) continue;

    availableEnvironments.push({
      environmentId: envId,
      label: readEnvironment(envId)?.label ?? "",
      machineKind: resolveEnvironmentMachineKind(presentation.serverConfig),
      projectId: matchingProject?.id ?? null,
      isSandbox: sandboxIds.has(envId),
      isLocal:
        envId === primaryEnvironmentId ||
        presentation.entry.target._tag === "PrimaryConnectionTarget" ||
        isDesktopLocalConnectionTarget(presentation.entry.target),
      connected: presentation.connection.phase === "connected",
      canOperate: readEnvironmentScope(envId, AuthOrchestrationOperateScope),
      supportsClientHandoff: offersClientThreadHandoff(presentation.serverConfig),
    });
  }

  const sourceSleepState = isDeletedSandboxEnvironment(threadRef.environmentId)
    ? "deleted"
    : sourcePresentation?.connection.phase === "connected"
      ? "awake"
      : "asleep";

  const targets = resolveActiveThreadMoveTargets({
    isServerThread: true,
    environmentId: threadRef.environmentId,
    isArchived: false,
    // Action menu renders running threads disabled using `state.isRunning`.
    isRunning: false,
    hasRunningSubagents: detail?.subagents.some((sub) => sub.completedAt === null) ?? false,
    handoff: shell.handoff,
    linkOrigin: shell.linkOrigin,
    canOperateSource:
      isSandboxSource && sourceSleepState === "asleep"
        ? !readEnvironmentScopeDenied(threadRef.environmentId, AuthOrchestrationOperateScope)
        : readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
    sourceSupportsClientHandoff:
      sourcePresentation?.serverConfig != null
        ? offersClientThreadHandoff(sourcePresentation.serverConfig)
        : null,
    isSandboxEnvironment: isSandboxSource,
    sandboxSleepState: sourceSleepState,
    isGitRepo: project !== null,
    sandboxHostEnvironmentId: sandboxHostEnvId,
    sandboxHostConnected: sandboxHostPresentation?.connection.phase === "connected",
    sandboxCliAvailable: sandboxStatus
      ? sandboxStatus.available && sandboxStatus.error === null
      : null,
    sandboxProfiles: sandboxStatus?.profiles ?? [],
    statusDefaultProfile: sandboxStatus?.defaultProfile ?? null,
    preferredDefaultProfile: readSandboxDefaultProfileOverride(),
    availableEnvironments,
    canContinueElsewhere:
      threadCanStartHandoff(shell.handoff) && readCanMoveThreads(threadRef.environmentId),
    isBusy: isThreadMoveBusy(readThreadMoveState(threadRef)),
  });

  const preferredDriver = (readEnvironmentProviders(threadRef.environmentId) ?? []).find(
    (p) => p.instanceId === shell.modelSelection.instanceId,
  )?.driver;
  const localTarget =
    targets.environments.find((env) => env.isLocal) ?? targets.environments[0] ?? null;

  return {
    canMoveToNewSandbox: targets.newSandbox !== null && targets.newSandbox.disabledReason === null,
    canMoveToLocal: isSandboxSource && localTarget !== null && localTarget.disabledReason === null,
    moveToLocalLabel: localTarget
      ? localTarget.isLocal
        ? resolve(msg("Move to Local"))
        : resolve(msg`Move to ${{ machine: localTarget.label }}`)
      : undefined,
    moveToNewSandbox: () => {
      if (!targets.newSandbox || targets.newSandbox.disabledReason !== null) return;
      void moveThreadToNewSandbox({
        threadRef,
        sandboxHostEnvironmentId: targets.newSandbox.hostEnvironmentId,
        ...(targets.newSandbox.defaultProfile
          ? { profile: targets.newSandbox.defaultProfile }
          : {}),
        ...(projectRepoUrl ? { repo: projectRepoUrl } : {}),
        ...(preferredDriver ? { preferredProvider: preferredDriver } : {}),
      });
    },
    moveToLocal: () => {
      if (!localTarget || localTarget.disabledReason !== null) return;
      void moveThreadToEnvironment({
        threadRef,
        targetEnvironmentId: localTarget.environmentId,
        targetLabel: localTarget.label,
        targetProjectId: localTarget.projectId,
        ...(preferredDriver ? { preferredProvider: preferredDriver } : {}),
      });
    },
  };
}
