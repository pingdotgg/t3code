import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadContextRecord,
  type UnknownContextRecord,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { type Dispatch, type SetStateAction, useRef, useState } from "react";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  type DraftSandboxTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { m } from "../../i18n/messages";
import {
  awaitAttachmentUploads,
  readAttachmentUpload,
  releaseDraftAttachments,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { buildMessageContext } from "../../lib/composerContextRecords";
import { resolveSharedThreadContextsForEnvironment } from "../../lib/sharedThreadContextBridge";
import { newMessageId, newThreadId } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects } from "../../state/entities";
import { readEnvironmentProviders } from "../../state/environments";
import { peerLinkEnvironment } from "../../state/peerLinks";
import {
  connectAndPrepareSandboxEnvironment,
  isSandboxCancelledError,
  type PreparedSandboxWorkspace,
  SandboxCancelledError,
  streamSandboxEnsure,
  tryReuseConnectedSandboxWorkspace,
  waitForSandboxProvidersSettled,
} from "../../state/sandbox";
import { readEnvironmentScope } from "../../state/session";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { boundAttachmentIds, withMessageContext } from "../ChatView.logic";
import { toastManager } from "../ui/toast";
import { prepareTurnAttachments } from "./chatViewSend";
import { composerDraftContentChanged } from "./composerSend.logic";
import { fileAttachmentCapabilityBlockReason } from "./composerAttachmentFiles";
import { IDLE_SANDBOX_DISPATCH_STATE, type SandboxDispatchState } from "./SandboxSetupBanner";
import {
  areSandboxProvidersSettled,
  findSandboxProviderNeedingSignIn,
  resolveSandboxModelSelection,
} from "./useSandboxDispatch.logic";
import { waitForEnvironmentProviderSignIn } from "./waitForProviderSignIn";

const MAX_SANDBOX_LOG_LINES = 80;

export interface SandboxComposerSendPayload {
  readonly sandboxTarget: DraftSandboxTarget;
  readonly draftBeforeSend: ComposerThreadDraftState | null;
  readonly rawMessageText: string;
  readonly outgoingMessageText: string;
  readonly title: string;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly buildOutgoingMessageContext: (
    attachmentIds: ReadonlyArray<string>,
    threadContextsOverride?: ReadonlyArray<ThreadContextRecord | UnknownContextRecord>,
  ) => ReturnType<typeof buildMessageContext>;
  readonly selectedModelSelection: ModelSelection;
  readonly selectedProviderDriverKind: ProviderDriverKind;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly composerClearOnSuccess: () => void;
}

function appendSandboxLogLine(
  existing: ReadonlyArray<string>,
  line: string | undefined,
): ReadonlyArray<string> {
  if (!line) return existing;
  const trimmed = line.trimEnd();
  if (trimmed.length === 0) return existing;
  const next = [...existing, trimmed];
  return next.length > MAX_SANDBOX_LOG_LINES ? next.slice(-MAX_SANDBOX_LOG_LINES) : next;
}

function releaseUnretainedDraftAttachments(
  attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
  liveDraft: ComposerThreadDraftState | null,
): void {
  if (attachments.length === 0) return;
  if (liveDraft === null) {
    releaseDraftAttachments(attachments);
    return;
  }
  const retainedIds = new Set([
    ...liveDraft.images.map((image) => image.id),
    ...liveDraft.files.map((file) => file.id),
  ]);
  const unretained = attachments.filter((attachment) => !retainedIds.has(attachment.id));
  if (unretained.length > 0) {
    releaseDraftAttachments(unretained);
  }
}

function holdDispatchIfDraftChanged(input: {
  readonly draftTarget: ComposerThreadTarget;
  readonly draftBeforeSend: ComposerThreadDraftState | null;
  readonly sandboxName: string;
  readonly setDraftSandboxTarget: (
    threadRef: ComposerThreadTarget,
    sandboxTarget: DraftSandboxTarget | undefined,
  ) => void;
  readonly setState: Dispatch<SetStateAction<SandboxDispatchState>>;
}): boolean {
  const liveDraft = useComposerDraftStore.getState().getComposerDraft(input.draftTarget);
  if (!composerDraftContentChanged(input.draftBeforeSend, liveDraft)) {
    return false;
  }
  input.setDraftSandboxTarget(input.draftTarget, {
    mode: "existing",
    sandboxName: input.sandboxName,
  });
  input.setState(IDLE_SANDBOX_DISPATCH_STATE);
  toastManager.add({
    type: "info",
    title: m(msg`Sandbox ${{ sandbox: input.sandboxName }} is ready`),
    description: m(msg("Draft changed while preparing the sandbox. Review it and send again.")),
  });
  return true;
}

function readCachedLinkedEnvironments(
  environmentId: EnvironmentId,
): ReadonlyMap<EnvironmentId, string> {
  const serverConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (!offersLinkedEnvironments(serverConfig)) {
    return new Map();
  }
  const result = appAtomRegistry.get(peerLinkEnvironment.names({ environmentId, input: {} }));
  if (!AsyncResult.isSuccess(result)) {
    return new Map();
  }
  return new Map(result.value.links.map((link) => [link.environmentId, link.label]));
}

function findReusablePreparedSandbox(input: {
  readonly sandboxName: string;
  readonly cached: PreparedSandboxWorkspace | undefined;
}): PreparedSandboxWorkspace | null {
  const { sandboxName, cached } = input;
  if (!cached || cached.sandboxName !== sandboxName) {
    return null;
  }
  const status = appAtomRegistry.get(environmentShell.statusAtom(cached.environmentId));
  const snapshot = appAtomRegistry.get(
    environmentShell.stateValueAtom(cached.environmentId),
  ).snapshot;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(cached.environmentId));
  if (status !== "live" || Option.isNone(snapshot) || config === null) {
    return null;
  }
  const project = readProjects().find(
    (candidate) =>
      candidate.environmentId === cached.environmentId && candidate.id === cached.project.id,
  );
  return project ? { ...cached, project } : null;
}

function promoteNewSandboxTargetToExisting(input: {
  readonly draftTarget: ComposerThreadTarget;
  readonly sandboxTarget: DraftSandboxTarget;
  readonly sandboxName: string;
  readonly setDraftSandboxTarget: (
    threadRef: ComposerThreadTarget,
    sandboxTarget: DraftSandboxTarget | undefined,
  ) => void;
}): void {
  if (input.sandboxTarget.mode !== "new") {
    return;
  }
  input.setDraftSandboxTarget(input.draftTarget, {
    mode: "existing",
    sandboxName: input.sandboxName,
    ...(input.sandboxTarget.profile ? { profile: input.sandboxTarget.profile } : {}),
  });
}

async function ensureAndPrepareSandbox(input: {
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly sourceProject: EnvironmentProject | null;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly sandboxTarget: DraftSandboxTarget;
  readonly controller: AbortController;
  readonly setState: Dispatch<SetStateAction<SandboxDispatchState>>;
}): Promise<PreparedSandboxWorkspace> {
  const {
    environmentId,
    projectCwd,
    sourceProject,
    currentBranch,
    repoUrl,
    sandboxTarget,
    controller,
    setState,
  } = input;
  if (sandboxTarget.mode === "local") {
    throw new Error(m(msg("No sandbox selected.")));
  }
  const hostServerConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  const resolvedProjectSettings = hostServerConfig
    ? sourceProject
      ? resolveProjectSettings(hostServerConfig.settings, sourceProject.id).settings
      : hostServerConfig.settings
    : null;
  const configuredBaseImage = resolvedProjectSettings?.sandboxBaseImage?.trim() || "";
  const configuredBaseImagePrebuilt = Boolean(
    configuredBaseImage && resolvedProjectSettings?.sandboxBaseImagePrebuilt,
  );
  const configuredImageCommands = configuredBaseImagePrebuilt
    ? []
    : (resolvedProjectSettings?.sandboxImageCommands ?? [])
        .map((cmd) => cmd.trim())
        .filter((cmd) => cmd.length > 0);
  const ensureEvent = await streamSandboxEnsure({
    environmentId,
    rpcInput: {
      mode: sandboxTarget.mode,
      ...(sandboxTarget.sandboxName ? { name: sandboxTarget.sandboxName } : {}),
      ...(sandboxTarget.profile ? { profile: sandboxTarget.profile } : {}),
      ...(sandboxTarget.mode === "new" && (sandboxTarget.repoUrl ?? repoUrl)
        ? { repo: sandboxTarget.repoUrl ?? repoUrl }
        : {}),
      ...(sandboxTarget.mode === "new" && sandboxTarget.useCurrentBranch && currentBranch
        ? { branch: currentBranch }
        : {}),
      ...(sandboxTarget.mode === "new" && configuredBaseImage
        ? { baseImage: configuredBaseImage }
        : {}),
      ...(sandboxTarget.mode === "new" && configuredBaseImagePrebuilt
        ? { baseImagePrebuilt: true }
        : {}),
      ...(sandboxTarget.mode === "new" && configuredImageCommands.length > 0
        ? { imageCommands: configuredImageCommands }
        : {}),
      ...(projectCwd ? { projectCwd } : {}),
    },
    signal: controller.signal,
    onEvent: (event) => {
      if (controller.signal.aborted) return;
      setState((previous) => ({
        ...previous,
        phase: event.stage === "error" ? "error" : "ensuring",
        stageLabel: event.message,
        sandboxName: event.sandboxName ?? previous.sandboxName,
        logs: appendSandboxLogLine(previous.logs, event.logLine),
        error: event.stage === "error" ? (event.error ?? event.message) : null,
      }));
    },
  });

  const sandboxName = ensureEvent.sandboxName ?? sandboxTarget.sandboxName ?? m(msg("sandbox"));
  const connection = ensureEvent.connection!;

  return connectAndPrepareSandboxEnvironment({
    connection,
    sandboxName,
    sourceEnvironmentId: environmentId,
    sourceProject,
    signal: controller.signal,
    onStage: (stage, message) => {
      if (controller.signal.aborted) return;
      setState((previous) => ({
        ...previous,
        phase: stage,
        stageLabel: message,
        sandboxName,
        error: null,
      }));
    },
  });
}

async function dispatchPreparedPromptToSandbox(input: {
  readonly prepared: PreparedSandboxWorkspace;
  readonly draftTarget: ComposerThreadTarget;
  readonly payload: SandboxComposerSendPayload;
  readonly controller: AbortController;
  readonly setState: Dispatch<SetStateAction<SandboxDispatchState>>;
  readonly setDraftSandboxTarget: (
    threadRef: ComposerThreadTarget,
    sandboxTarget: DraftSandboxTarget | undefined,
  ) => void;
  readonly startThreadTurn: (input: {
    environmentId: EnvironmentId;
    input: Parameters<typeof threadEnvironment.startTurn.run>[1]["input"];
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly navigate: ReturnType<typeof useNavigate>;
}): Promise<boolean> {
  const {
    prepared,
    draftTarget,
    payload,
    controller,
    setState,
    setDraftSandboxTarget,
    startThreadTurn,
    navigate,
  } = input;

  if (controller.signal.aborted) {
    throw new SandboxCancelledError({});
  }

  let providers = readEnvironmentProviders(prepared.environmentId) ?? [];
  const preferredProviderQuery = {
    preferredSelection: payload.selectedModelSelection,
    preferredDriver: payload.selectedProviderDriverKind,
  };
  if (!areSandboxProvidersSettled(providers, preferredProviderQuery)) {
    setState((previous) => ({
      ...previous,
      phase: "connecting",
      stageLabel: m(msg`Checking providers in ${{ sandbox: prepared.sandboxName }}…`),
      sandboxName: prepared.sandboxName,
      error: null,
    }));
    providers = await waitForSandboxProvidersSettled(
      prepared.environmentId,
      controller.signal,
      preferredProviderQuery,
    );
    if (controller.signal.aborted) {
      throw new SandboxCancelledError({});
    }
  }

  const providerNeedingSignIn = findSandboxProviderNeedingSignIn({
    providers,
    preferredSelection: payload.selectedModelSelection,
    preferredDriver: payload.selectedProviderDriverKind,
  });
  if (
    providerNeedingSignIn !== null &&
    readEnvironmentScope(prepared.environmentId, AuthProvidersManageScope)
  ) {
    const providerLabel = providerNeedingSignIn.displayName ?? providerNeedingSignIn.driver;
    setState((previous) => ({
      ...previous,
      phase: "waiting_auth",
      stageLabel: m(
        msg`Waiting for ${{ provider: providerLabel }} sign-in in ${{ sandbox: prepared.sandboxName }}…`,
      ),
      sandboxName: prepared.sandboxName,
      hasQueuedPrompt: true,
      error: null,
      authRequest: {
        environmentId: prepared.environmentId,
        environmentLabel: prepared.sandboxName,
        instanceId: providerNeedingSignIn.instanceId,
        queuedPrompt: true,
      },
    }));
    await waitForEnvironmentProviderSignIn({
      environmentId: prepared.environmentId,
      instanceId: providerNeedingSignIn.instanceId,
      signal: controller.signal,
    });
    if (controller.signal.aborted) {
      throw new SandboxCancelledError({});
    }
    setState((previous) => ({
      ...previous,
      authRequest: null,
    }));
    providers = readEnvironmentProviders(prepared.environmentId) ?? providers;
  }

  const resolvedModel = resolveSandboxModelSelection({
    providers,
    preferredSelection: payload.selectedModelSelection,
    preferredDriver: payload.selectedProviderDriverKind,
    rawMessageText: payload.rawMessageText,
    defaultOutgoingText: payload.outgoingMessageText,
  });
  if (!resolvedModel.ok) {
    throw new Error(resolvedModel.error);
  }

  if (
    holdDispatchIfDraftChanged({
      draftTarget,
      draftBeforeSend: payload.draftBeforeSend,
      sandboxName: prepared.sandboxName,
      setDraftSandboxTarget,
      setState,
    })
  ) {
    return false;
  }

  setState((previous) => ({
    ...previous,
    phase: "dispatching",
    stageLabel: m(msg`Starting thread in ${{ sandbox: prepared.sandboxName }}…`),
    sandboxName: prepared.sandboxName,
    hasQueuedPrompt: true,
    error: null,
  }));

  const sandboxConfig =
    appAtomRegistry.get(environmentServerConfigsAtom).get(prepared.environmentId) ?? null;
  const fileBlockReason = fileAttachmentCapabilityBlockReason({
    files: payload.files,
    attachmentUploadsCapabilityKnown: sandboxConfig !== null,
    supportsAttachmentUploads: sandboxConfig !== null,
    maxFileAttachmentBytes:
      sandboxConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
  });
  if (fileBlockReason !== null) {
    throw new Error(fileBlockReason);
  }

  if (payload.attachments.length > 0) {
    for (const attachment of payload.attachments) {
      const upload = readAttachmentUpload(attachment.id);
      if (upload?.status !== "ready" || upload.environmentId !== prepared.environmentId) {
        startAttachmentUpload({
          environmentId: prepared.environmentId,
          image: attachment,
          force: true,
          draftTarget,
        });
      }
    }
    await awaitAttachmentUploads(payload.attachments.map((attachment) => attachment.id));
    if (controller.signal.aborted) {
      throw new SandboxCancelledError({});
    }
  }

  const uploadedAttachments =
    payload.attachments.length > 0
      ? await prepareTurnAttachments({
          environmentId: prepared.environmentId,
          attachments: payload.attachments,
          usesAttachmentUploads: sandboxConfig !== null,
          draftTarget,
        })
      : [];

  if (controller.signal.aborted) {
    throw new SandboxCancelledError({});
  }

  const resolvedThreadContexts = await resolveSharedThreadContextsForEnvironment({
    targetEnvironmentId: prepared.environmentId,
    explicitLinkedEnvironments: readCachedLinkedEnvironments(prepared.environmentId),
    text: resolvedModel.text,
    threadContexts: payload.threadContexts,
  });
  if (controller.signal.aborted) {
    throw new SandboxCancelledError({});
  }

  if (
    holdDispatchIfDraftChanged({
      draftTarget,
      draftBeforeSend: payload.draftBeforeSend,
      sandboxName: prepared.sandboxName,
      setDraftSandboxTarget,
      setState,
    })
  ) {
    return false;
  }

  const targetThreadId = newThreadId();
  const createdAt = new Date().toISOString();
  const messageContext = payload.buildOutgoingMessageContext(
    boundAttachmentIds(uploadedAttachments, payload.attachments),
    resolvedThreadContexts,
  );

  const startResult = await startThreadTurn({
    environmentId: prepared.environmentId,
    input: {
      threadId: targetThreadId,
      message: {
        messageId: newMessageId(),
        role: "user",
        attachments: uploadedAttachments,
        ...withMessageContext({
          text: resolvedModel.text,
          context: messageContext,
        }),
      },
      modelSelection: resolvedModel.selection,
      titleSeed: payload.title,
      runtimeMode: payload.runtimeMode,
      interactionMode: payload.interactionMode,
      dispatchMode: "auto",
      bootstrap: {
        createThread: {
          projectId: prepared.project.id,
          title: payload.title,
          modelSelection: resolvedModel.selection,
          runtimeMode: payload.runtimeMode,
          interactionMode: payload.interactionMode,
          branch: null,
          worktreePath: null,
          createdAt,
        },
      },
      createdAt,
    },
  });

  if (startResult._tag === "Failure") {
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(startResult), m) ??
        m(msg("Could not start thread inside sandbox.")),
    );
  }

  if (resolvedModel.fallbackNotice) {
    toastManager.add({
      type: "info",
      title: m(msg`Started in ${{ sandbox: prepared.sandboxName }}`),
      description: resolvedModel.fallbackNotice,
    });
  }

  const liveDraftAfterSend = useComposerDraftStore.getState().getComposerDraft(draftTarget);
  if (!composerDraftContentChanged(payload.draftBeforeSend, liveDraftAfterSend)) {
    payload.composerClearOnSuccess();
    releaseDraftAttachments(payload.attachments);
  } else {
    releaseUnretainedDraftAttachments(payload.attachments, liveDraftAfterSend);
  }
  setDraftSandboxTarget(draftTarget, { mode: "local" });
  setState(IDLE_SANDBOX_DISPATCH_STATE);

  await navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(scopeThreadRef(prepared.environmentId, targetThreadId)),
  });
  return true;
}

async function executePromptDispatchToSandbox(input: {
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly sourceProject: EnvironmentProject | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly payload: SandboxComposerSendPayload;
  readonly abortControllerRef: { current: AbortController | null };
  readonly inFlightRef: { current: boolean };
  readonly launchInFlightRef: { current: boolean };
  readonly preparedByNameRef: { current: Map<string, PreparedSandboxWorkspace> };
  readonly setState: Dispatch<SetStateAction<SandboxDispatchState>>;
  readonly setDraftSandboxTarget: (
    threadRef: ComposerThreadTarget,
    sandboxTarget: DraftSandboxTarget | undefined,
  ) => void;
  readonly startThreadTurn: (input: {
    environmentId: EnvironmentId;
    input: Parameters<typeof threadEnvironment.startTurn.run>[1]["input"];
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly navigate: ReturnType<typeof useNavigate>;
}): Promise<boolean> {
  const {
    environmentId,
    projectCwd,
    sourceProject,
    draftTarget,
    currentBranch,
    repoUrl,
    payload,
    abortControllerRef,
    inFlightRef,
    launchInFlightRef,
    preparedByNameRef,
    setState,
    setDraftSandboxTarget,
    startThreadTurn,
    navigate,
  } = input;

  if (inFlightRef.current) return false;
  inFlightRef.current = true;
  launchInFlightRef.current = false;
  const controller = new AbortController();
  abortControllerRef.current = controller;

  const reusablePrepared =
    payload.sandboxTarget.mode === "existing" && payload.sandboxTarget.sandboxName
      ? findReusablePreparedSandbox({
          sandboxName: payload.sandboxTarget.sandboxName,
          cached: preparedByNameRef.current.get(payload.sandboxTarget.sandboxName),
        })
      : null;

  setState({
    ...IDLE_SANDBOX_DISPATCH_STATE,
    phase: reusablePrepared ? "connecting" : "ensuring",
    stageLabel: reusablePrepared
      ? m(msg`Checking sandbox ${reusablePrepared.sandboxName}…`)
      : payload.sandboxTarget.mode === "new"
        ? m(msg("Creating and booting sandbox…"))
        : m(msg("Connecting to sandbox…")),
    sandboxName: reusablePrepared?.sandboxName ?? payload.sandboxTarget.sandboxName ?? null,
    hasQueuedPrompt: true,
  });

  try {
    let prepared = reusablePrepared;
    if (
      prepared === null &&
      payload.sandboxTarget.mode === "existing" &&
      payload.sandboxTarget.sandboxName
    ) {
      prepared = await tryReuseConnectedSandboxWorkspace({
        sandboxName: payload.sandboxTarget.sandboxName,
        sourceEnvironmentId: environmentId,
        sourceProject,
        repoUrl,
        signal: controller.signal,
      });
      if (prepared !== null) {
        preparedByNameRef.current.set(prepared.sandboxName, prepared);
      }
    }
    if (prepared === null) {
      prepared = await ensureAndPrepareSandbox({
        environmentId,
        projectCwd,
        sourceProject,
        currentBranch,
        repoUrl,
        sandboxTarget: payload.sandboxTarget,
        controller,
        setState,
      });
      preparedByNameRef.current.set(prepared.sandboxName, prepared);
      promoteNewSandboxTargetToExisting({
        draftTarget,
        sandboxTarget: payload.sandboxTarget,
        sandboxName: prepared.sandboxName,
        setDraftSandboxTarget,
      });
    }
    return await dispatchPreparedPromptToSandbox({
      prepared,
      draftTarget,
      payload,
      controller,
      setState,
      setDraftSandboxTarget,
      startThreadTurn,
      navigate,
    });
  } catch (error) {
    if (isSandboxCancelledError(error) || controller.signal.aborted) {
      setState(IDLE_SANDBOX_DISPATCH_STATE);
      return false;
    }
    const message =
      error instanceof Error
        ? error.message
        : m(msg("Could not start or dispatch prompt to sandbox."));
    setState((previous) => ({
      ...previous,
      phase: "error",
      stageLabel: m(msg("Sandbox setup failed")),
      hasQueuedPrompt: false,
      error: message,
      authRequest: null,
    }));
    return false;
  } finally {
    if (abortControllerRef.current === controller) {
      abortControllerRef.current = null;
      inFlightRef.current = false;
      launchInFlightRef.current = false;
    }
  }
}

async function executeLaunchSandboxNow(input: {
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly sourceProject: EnvironmentProject | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly sandboxTarget: DraftSandboxTarget;
  readonly abortControllerRef: { current: AbortController | null };
  readonly inFlightRef: { current: boolean };
  readonly launchInFlightRef: { current: boolean };
  readonly preparedByNameRef: { current: Map<string, PreparedSandboxWorkspace> };
  readonly queuedPayloadRef: { current: SandboxComposerSendPayload | null };
  readonly setState: Dispatch<SetStateAction<SandboxDispatchState>>;
  readonly setDraftSandboxTarget: (
    threadRef: ComposerThreadTarget,
    sandboxTarget: DraftSandboxTarget | undefined,
  ) => void;
  readonly startThreadTurn: (input: {
    environmentId: EnvironmentId;
    input: Parameters<typeof threadEnvironment.startTurn.run>[1]["input"];
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly navigate: ReturnType<typeof useNavigate>;
}): Promise<boolean> {
  const {
    environmentId,
    projectCwd,
    sourceProject,
    draftTarget,
    currentBranch,
    repoUrl,
    sandboxTarget,
    abortControllerRef,
    inFlightRef,
    launchInFlightRef,
    preparedByNameRef,
    queuedPayloadRef,
    setState,
    setDraftSandboxTarget,
    startThreadTurn,
    navigate,
  } = input;

  if (inFlightRef.current || sandboxTarget.mode === "local") return false;
  inFlightRef.current = true;
  launchInFlightRef.current = true;
  queuedPayloadRef.current = null;
  const controller = new AbortController();
  abortControllerRef.current = controller;

  setState({
    ...IDLE_SANDBOX_DISPATCH_STATE,
    phase: "ensuring",
    stageLabel:
      sandboxTarget.mode === "new"
        ? m(msg("Creating and booting sandbox…"))
        : m(msg("Connecting to sandbox…")),
    sandboxName: sandboxTarget.sandboxName ?? null,
  });

  try {
    let prepared =
      sandboxTarget.mode === "existing" && sandboxTarget.sandboxName
        ? (findReusablePreparedSandbox({
            sandboxName: sandboxTarget.sandboxName,
            cached: preparedByNameRef.current.get(sandboxTarget.sandboxName),
          }) ??
          (await tryReuseConnectedSandboxWorkspace({
            sandboxName: sandboxTarget.sandboxName,
            sourceEnvironmentId: environmentId,
            sourceProject,
            repoUrl,
            signal: controller.signal,
          })))
        : null;
    if (prepared === null) {
      prepared = await ensureAndPrepareSandbox({
        environmentId,
        projectCwd,
        sourceProject,
        currentBranch,
        repoUrl,
        sandboxTarget,
        controller,
        setState,
      });
    }
    if (controller.signal.aborted) {
      throw new SandboxCancelledError({});
    }
    preparedByNameRef.current.set(prepared.sandboxName, prepared);
    setDraftSandboxTarget(draftTarget, {
      mode: "existing",
      sandboxName: prepared.sandboxName,
      ...(sandboxTarget.profile ? { profile: sandboxTarget.profile } : {}),
    });

    const queued = queuedPayloadRef.current;
    queuedPayloadRef.current = null;
    if (queued !== null) {
      launchInFlightRef.current = false;
      return await dispatchPreparedPromptToSandbox({
        prepared,
        draftTarget,
        payload: queued,
        controller,
        setState,
        setDraftSandboxTarget,
        startThreadTurn,
        navigate,
      });
    }

    setState(IDLE_SANDBOX_DISPATCH_STATE);
    toastManager.add({
      type: "success",
      title: m(msg`Sandbox ${{ sandbox: prepared.sandboxName }} is ready`),
      description: m(msg("Prompts sent from this draft will run in this sandbox.")),
    });
    return true;
  } catch (error) {
    if (isSandboxCancelledError(error) || controller.signal.aborted) {
      setState(IDLE_SANDBOX_DISPATCH_STATE);
      return false;
    }
    const message = error instanceof Error ? error.message : m(msg("Could not launch sandbox."));
    setState((previous) => ({
      ...previous,
      phase: "error",
      stageLabel: m(msg("Sandbox launch failed")),
      hasQueuedPrompt: false,
      error: message,
      authRequest: null,
    }));
    return false;
  } finally {
    if (abortControllerRef.current === controller) {
      abortControllerRef.current = null;
      inFlightRef.current = false;
      launchInFlightRef.current = false;
      queuedPayloadRef.current = null;
    }
  }
}

export function useSandboxDispatch(input: {
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly sourceProject: EnvironmentProject | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
}) {
  const { environmentId, projectCwd, sourceProject, draftTarget, currentBranch, repoUrl } = input;
  const navigate = useNavigate();
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const setDraftSandboxTarget = useComposerDraftStore((store) => store.setDraftSandboxTarget);

  const [state, setState] = useState<SandboxDispatchState>(IDLE_SANDBOX_DISPATCH_STATE);
  const abortControllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const launchInFlightRef = useRef(false);
  const queuedPayloadRef = useRef<SandboxComposerSendPayload | null>(null);
  const preparedByNameRef = useRef(new Map<string, PreparedSandboxWorkspace>());

  const busy =
    state.phase === "ensuring" ||
    state.phase === "connecting" ||
    state.phase === "opening_project" ||
    state.phase === "waiting_auth" ||
    state.phase === "dispatching";
  const canQueuePrompt =
    busy &&
    state.phase !== "dispatching" &&
    state.phase !== "waiting_auth" &&
    !state.hasQueuedPrompt;

  const cancel = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightRef.current = false;
    launchInFlightRef.current = false;
    queuedPayloadRef.current = null;
    setState(IDLE_SANDBOX_DISPATCH_STATE);
  };

  const dismiss = () => {
    if (busy) return;
    setState(IDLE_SANDBOX_DISPATCH_STATE);
  };

  const dispatchPromptToSandbox = (payload: SandboxComposerSendPayload): Promise<boolean> => {
    if (inFlightRef.current && launchInFlightRef.current && !queuedPayloadRef.current) {
      queuedPayloadRef.current = payload;
      setState((previous) => ({
        ...previous,
        hasQueuedPrompt: true,
        error: null,
      }));
      return Promise.resolve(true);
    }
    return executePromptDispatchToSandbox({
      environmentId,
      projectCwd,
      sourceProject,
      draftTarget,
      currentBranch,
      repoUrl,
      payload,
      abortControllerRef,
      inFlightRef,
      launchInFlightRef,
      preparedByNameRef,
      setState,
      setDraftSandboxTarget,
      startThreadTurn,
      navigate,
    });
  };

  const launchSandboxNow = (sandboxTarget: DraftSandboxTarget) =>
    executeLaunchSandboxNow({
      environmentId,
      projectCwd,
      sourceProject,
      draftTarget,
      currentBranch,
      repoUrl,
      sandboxTarget,
      abortControllerRef,
      inFlightRef,
      launchInFlightRef,
      preparedByNameRef,
      queuedPayloadRef,
      setState,
      setDraftSandboxTarget,
      startThreadTurn,
      navigate,
    });

  return {
    state,
    busy,
    canQueuePrompt,
    cancel,
    dismiss,
    dispatchPromptToSandbox,
    launchSandboxNow,
  };
}
