import { normalizeSandboxCloneBranch } from "@t3tools/client-runtime/state/sandbox-logic";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  runAtomCommand,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, useMessages } from "gt-react";
import { useLayoutEffect } from "react";

import {
  composerDraftHasUserContent,
  type ComposerThreadTarget,
  type DraftSandboxTarget,
  type DraftThreadEnvMode,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { configuredControlPlaneUrl } from "../../state/sandboxControlPlane";
import type { MessageResolver } from "../../i18n/messages";
import {
  awaitAttachmentUploads,
  readAttachmentUpload,
  releaseDraftAttachments,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { resolveSharedThreadContextsForEnvironment } from "../../lib/sharedThreadContextBridge";
import { newMessageId, newThreadId, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects } from "../../state/entities";
import { readEnvironmentProviders } from "../../state/environments";
import { peerLinkEnvironment } from "../../state/peerLinks";
import {
  connectAndPrepareSandboxEnvironment,
  isSandboxCancelledError,
  type PreparedSandboxWorkspace,
  readSandboxDefaultProfileOverride,
  SandboxCancelledError,
  sandboxEnvironment,
  streamSandboxEnsure,
  tryReuseConnectedSandboxWorkspace,
  waitForSandboxProvidersSettled,
  wakeExistingSandboxEnvironment,
  shownSandboxName,
} from "../../state/sandbox";
import { readEnvironmentScope } from "../../state/session";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { threadEnvironment } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  repoMatchesSandbox,
  resolveSandboxTargetExplicitBranch,
} from "../BranchToolbarSandboxSelector.logic";
import { boundAttachmentIds, withMessageContext } from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  offerFanoutRecovery,
  reportFanoutStarts,
  prepareTurnAttachments,
  startFanoutThread,
} from "./chatViewSend";
import { fileAttachmentCapabilityBlockReason } from "./composerAttachmentFiles";
import {
  canQueueSandboxPrompt,
  getSandboxDispatchEntry,
  isSandboxDispatchBusy,
  readSandboxDispatchState,
  registerSandboxDispatchOwner,
  type SandboxComposerSendPayload,
  type SandboxDispatchEntry,
  type SandboxWakeSendPayload,
  updateSandboxDispatchState,
  useSandboxDispatchState,
} from "./sandboxDispatchStore";
import { IDLE_SANDBOX_DISPATCH_STATE, type SandboxDispatchMode } from "./SandboxSetupBanner";
import {
  areSandboxProvidersSettled,
  findSandboxProviderNeedingSignIn,
  resolveSandboxModelSelection,
  resolveSandboxWorktreePlan,
} from "./useSandboxDispatch.logic";
import { carryFanoutSelections } from "./useDraftEnvironmentRouting";
import { waitForEnvironmentProviderSignIn } from "./waitForProviderSignIn";

const MAX_SANDBOX_LOG_LINES = 80;

function draftTargetOwnerKey(draftTarget: ComposerThreadTarget): string {
  return typeof draftTarget === "string" ? draftTarget : scopedThreadKey(draftTarget);
}

function setDraftSandboxTargetInStore(
  threadRef: ComposerThreadTarget,
  sandboxTarget: DraftSandboxTarget | undefined,
): void {
  useComposerDraftStore.getState().setDraftSandboxTarget(threadRef, sandboxTarget);
}

function formatQueuedPromptPreview(
  rawText: string,
  attachmentCount: number,
  resolve: MessageResolver,
): string {
  if (rawText !== ATTACHMENT_ONLY_BOOTSTRAP_PROMPT) {
    const singleLine = rawText.replace(/\s+/g, " ").trim();
    if (singleLine.length > 0) {
      return singleLine.length > 140 ? `${singleLine.slice(0, 139)}…` : singleLine;
    }
  }
  if (attachmentCount > 0) {
    return resolve(
      msg`${plural(
        { count: attachmentCount },
        {
          one: part`${{ count: attachmentCount }} attached file`,
          other: part`${{ count: attachmentCount }} attached files`,
        },
      )}`,
    );
  }
  return resolve(msg("Message queued"));
}

function restoreQueuedPromptIfDraftEmpty(
  draftTarget: ComposerThreadTarget,
  payload: Pick<SandboxComposerSendPayload, "restoreDraft">,
): void {
  const liveDraft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
  if (!liveDraft || !composerDraftHasUserContent(liveDraft)) {
    payload.restoreDraft();
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw new SandboxCancelledError({});
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new SandboxCancelledError({}));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function prepareSandboxWorktreeBootstrap(input: {
  readonly prepared: PreparedSandboxWorkspace;
  readonly requestedBranch: string | null;
  readonly startFromOrigin: boolean;
  readonly signal: AbortSignal;
}): Promise<{
  readonly baseBranch: string;
  readonly startFromOrigin: boolean;
}> {
  const { prepared, requestedBranch, startFromOrigin, signal } = input;
  const cwd = prepared.project.workspaceRoot;
  const trimmedBranch = requestedBranch?.trim() || null;

  const [refsResult, statusResult, requestedRefsResult] = await Promise.all([
    raceWithAbort(
      runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.readRefs,
        { environmentId: prepared.environmentId, input: { cwd, limit: 2 } },
        { label: vcsEnvironment.readRefs.label, reportFailure: false },
      ),
      signal,
    ),
    raceWithAbort(
      runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.refreshLocalStatusForPicker,
        { environmentId: prepared.environmentId, input: { cwd, omitResult: false } },
        { label: vcsEnvironment.refreshLocalStatusForPicker.label, reportFailure: false },
      ),
      signal,
    ),
    trimmedBranch
      ? raceWithAbort(
          runAtomCommand(
            appAtomRegistry,
            vcsEnvironment.readRefs,
            {
              environmentId: prepared.environmentId,
              input: {
                cwd,
                query: trimmedBranch.slice(0, 256),
                includeMatchingRemoteRefs: true,
                refresh: true,
              },
            },
            { label: vcsEnvironment.readRefs.label, reportFailure: false },
          ),
          signal,
        )
      : Promise.resolve(null),
  ]);

  const sandboxRefs = refsResult._tag === "Success" ? refsResult.value.refs : [];
  const sandboxCurrentBranch =
    statusResult._tag === "Success" && !("omitted" in statusResult.value)
      ? (statusResult.value.refName ?? null)
      : null;
  const requestedBranchExistsInSandbox =
    trimmedBranch !== null &&
    requestedRefsResult !== null &&
    requestedRefsResult._tag === "Success" &&
    requestedRefsResult.value.refs.some((ref) => ref.name === trimmedBranch);

  return resolveSandboxWorktreePlan({
    requestedBranch: trimmedBranch,
    startFromOrigin,
    sandboxRefs,
    sandboxCurrentBranch,
    requestedBranchExistsInSandbox,
  });
}

async function switchSandboxBranchIfNeeded(input: {
  readonly prepared: PreparedSandboxWorkspace;
  readonly requestedBranch: string;
  readonly signal: AbortSignal;
  readonly resolve: MessageResolver;
}): Promise<void> {
  const { prepared, requestedBranch, signal, resolve } = input;
  const cwd = prepared.project.workspaceRoot;
  const trimmed = requestedBranch.trim();
  if (trimmed.length === 0) return;

  const normalized = normalizeSandboxCloneBranch(trimmed);
  const statusResult = await raceWithAbort(
    runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.refreshLocalStatusForPicker,
      { environmentId: prepared.environmentId, input: { cwd, omitResult: false } },
      { label: vcsEnvironment.refreshLocalStatusForPicker.label, reportFailure: false },
    ),
    signal,
  );
  const currentSandboxBranch =
    statusResult._tag === "Success" && !("omitted" in statusResult.value)
      ? (statusResult.value.refName ?? null)
      : null;
  if (
    currentSandboxBranch &&
    (currentSandboxBranch === trimmed ||
      (normalized !== null && currentSandboxBranch === normalized))
  ) {
    return;
  }

  const switchResult = await raceWithAbort(
    runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.switchRef,
      {
        environmentId: prepared.environmentId,
        input: { cwd, refName: trimmed },
      },
      { label: vcsEnvironment.switchRef.label, reportFailure: false },
    ),
    signal,
  );
  if (switchResult._tag === "Failure") {
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(switchResult), resolve) ??
        resolve(msg`Could not switch branch to ${{ branch: trimmed }} inside sandbox.`),
    );
  }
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
}): void {
  if (input.sandboxTarget.mode !== "new") {
    return;
  }
  setDraftSandboxTargetInStore(input.draftTarget, {
    mode: "existing",
    sandboxName: input.sandboxName,
    ...(input.sandboxTarget.profile ? { profile: input.sandboxTarget.profile } : {}),
  });
}

async function ensureAndPrepareSandbox(input: {
  readonly ownerKey: string;
  readonly environmentId: EnvironmentId;
  readonly sourceProject: EnvironmentProject | null;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly sandboxTarget: DraftSandboxTarget;
  readonly dispatchMode: SandboxDispatchMode;
  readonly controller: AbortController;
  readonly resolve: MessageResolver;
}): Promise<PreparedSandboxWorkspace> {
  const {
    ownerKey,
    environmentId,
    sourceProject,
    currentBranch,
    repoUrl,
    sandboxTarget,
    dispatchMode,
    controller,
    resolve,
  } = input;
  if (sandboxTarget.mode === "local") {
    throw new Error(resolve(msg("No sandbox selected.")));
  }
  const hostServerConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  const settingsProject =
    sourceProject && !isScratchProject(sourceProject, hostServerConfig?.scratchWorkspaceRoot)
      ? sourceProject
      : null;
  const resolvedProjectSettings = hostServerConfig
    ? resolveProjectSettings(hostServerConfig.settings, settingsProject?.id ?? null).settings
    : null;
  const cloneBranch =
    sandboxTarget.mode === "new"
      ? normalizeSandboxCloneBranch(
          resolveSandboxTargetExplicitBranch(sandboxTarget, currentBranch),
        )
      : null;
  const hasControlPlane = configuredControlPlaneUrl() !== null;
  const localProjectCwd =
    !hasControlPlane && sourceProject && sourceProject.environmentId === environmentId
      ? sourceProject.workspaceRoot
      : undefined;
  const rawNewProvider =
    sandboxTarget.mode === "new" ? sandboxTarget.provider?.trim() || undefined : undefined;
  const needsCachedStatus =
    (sandboxTarget.mode === "existing" &&
      !sandboxTarget.profile &&
      Boolean(sandboxTarget.sandboxName)) ||
    sandboxTarget.mode === "new";
  const cachedSandboxStatus = needsCachedStatus
    ? ((localProjectCwd
        ? selectEnvironmentQueryData(
            appAtomRegistry.get(
              sandboxEnvironment.status({
                environmentId,
                input: { projectCwd: localProjectCwd },
              }),
            ),
          )
        : undefined) ??
      selectEnvironmentQueryData(
        appAtomRegistry.get(sandboxEnvironment.status({ environmentId, input: {} })),
      ))
    : undefined;
  const cachedExistingProfile =
    sandboxTarget.mode === "existing" && !sandboxTarget.profile && sandboxTarget.sandboxName
      ? (cachedSandboxStatus?.sandboxes.find(
          (candidate) => candidate.name === sandboxTarget.sandboxName,
        )?.profile ?? null)
      : null;
  const resolvedProfile =
    sandboxTarget.profile ||
    cachedExistingProfile ||
    (sandboxTarget.mode === "new"
      ? resolvedProjectSettings?.sandboxProfile?.trim() || readSandboxDefaultProfileOverride()
      : null);
  const profile = resolvedProfile
    ? cachedSandboxStatus?.profiles.find((candidate) => candidate.name === resolvedProfile)
    : cachedSandboxStatus?.profiles.find((candidate) => candidate.isDefault);
  const resolvedProfileProviders = profile?.providers;
  const resolvedProvider =
    rawNewProvider &&
    (!resolvedProfileProviders ||
      resolvedProfileProviders.length <= 1 ||
      (resolvedProfileProviders.some((candidate) => candidate.name === rawNewProvider) &&
        rawNewProvider !== resolvedProfileProviders[0]?.name))
      ? rawNewProvider
      : undefined;
  const ensureEvent = await streamSandboxEnsure({
    environmentId,
    rpcInput: {
      mode: sandboxTarget.mode,
      ...(sandboxTarget.mode === "new" && !sandboxTarget.sandboxName?.trim()
        ? { nameSeed: sandboxTarget.nameSeed ?? ownerKey }
        : {}),
      ...(sandboxTarget.sandboxName ? { name: sandboxTarget.sandboxName } : {}),
      ...(resolvedProfile ? { profile: resolvedProfile } : {}),
      ...(resolvedProvider ? { provider: resolvedProvider } : {}),
      ...(sandboxTarget.mode === "new" && sandboxTarget.waitSetup ? { waitSetup: true } : {}),
      ...(sandboxTarget.mode === "new" && sandboxTarget.skipStart ? { skipStart: true } : {}),
      ...(localProjectCwd ? { projectCwd: localProjectCwd } : {}),
      ...(sandboxTarget.mode === "new" && !profile?.defaultRepo && repoUrl
        ? { repo: repoUrl }
        : {}),
      ...(cloneBranch && (!profile?.defaultRepo || repoMatchesSandbox(profile.defaultRepo, repoUrl))
        ? { branch: cloneBranch }
        : {}),
    },
    signal: controller.signal,
    onEvent: (event) => {
      if (controller.signal.aborted) return;
      updateSandboxDispatchState(ownerKey, (previous) => ({
        ...previous,
        phase: event.stage === "error" ? "error" : "ensuring",
        mode: previous.mode ?? dispatchMode,
        stageLabel: event.message,
        sandboxName: event.sandboxName ?? previous.sandboxName,
        logs: appendSandboxLogLine(previous.logs, event.logLine),
        error: event.stage === "error" ? (event.error ?? event.message) : null,
      }));
    },
  });

  if (
    sandboxTarget.mode === "new" &&
    sandboxTarget.profile &&
    settingsProject?.environmentId === environmentId &&
    hostServerConfig?.environment.capabilities.projectSettingsOverrides === true &&
    resolvedProjectSettings?.sandboxProfile?.trim() !== sandboxTarget.profile &&
    appAtomRegistry.get(serverEnvironment.updateSettings.permissionAtom(environmentId))
  ) {
    // The project's default profile follows the one most recently used to create a sandbox for it.
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
        environmentId,
        input: {
          patch: {
            projectSettingsOverrides: {
              [settingsProject.id]: {
                ...hostServerConfig.settings.projectSettingsOverrides[settingsProject.id],
                sandboxProfile: sandboxTarget.profile,
              },
            },
          },
        },
      },
      { label: serverEnvironment.updateSettings.label, reportFailure: false },
    );
  }

  const sandboxName =
    ensureEvent.sandboxName ?? sandboxTarget.sandboxName ?? resolve(msg("sandbox"));
  const connection = ensureEvent.connection!;

  return connectAndPrepareSandboxEnvironment({
    connection,
    sandboxName,
    sourceEnvironmentId: environmentId,
    sourceProject,
    signal: controller.signal,
    onStage: (stage, message) => {
      if (controller.signal.aborted) return;
      updateSandboxDispatchState(ownerKey, (previous) => ({
        ...previous,
        phase: stage,
        mode: previous.mode ?? dispatchMode,
        stageLabel: message,
        sandboxName,
        error: null,
      }));
    },
  });
}

function sandboxRetryKey(payload: SandboxComposerSendPayload, selection: ModelSelection) {
  return JSON.stringify([
    "sandbox",
    selection.instanceId,
    selection.model,
    payload.rawMessageText,
    payload.buildOutgoingMessageContext([])?.records.map((record) => record.contextId) ?? [],
  ]);
}

type PreparedSandboxDispatch = {
  readonly resolve: MessageResolver;
  readonly environmentId: EnvironmentId;
  readonly sourceProject: EnvironmentProject | null;
  readonly repoUrl: string | undefined;
  readonly sandboxTarget: DraftSandboxTarget;
  readonly prepared: PreparedSandboxWorkspace;
  readonly ownerKey: string;
  readonly entry: SandboxDispatchEntry;
  readonly draftTarget: ComposerThreadTarget;
  readonly currentBranch: string | null;
  readonly controller: AbortController;
};

type PreparedPrompt = PreparedSandboxDispatch & { readonly payload: SandboxComposerSendPayload };

async function dispatchPreparedPromptToSandbox(input: PreparedPrompt): Promise<boolean> {
  const { payload, controller, entry, draftTarget, ownerKey, resolve } = input;
  const batch = payload.multiple;
  if (!batch) return dispatchSandboxModel(input);

  // The sign-in dialog and attachment upload queue each have one owner per draft.
  // Start the next thread after its predecessor is acknowledged, while both agents run in parallel.
  const pending = new Set(batch.targets);
  const used = new Set<EnvironmentId>();
  for (const target of batch.targets) {
    if (controller.signal.aborted) break;
    try {
      const prepared =
        batch.fresh && (target !== batch.targets[0] || input.sandboxTarget.mode !== "new")
          ? await ensureAndPrepareSandbox({
              ...input,
              sandboxTarget: { ...payload.sandboxTarget, nameSeed: randomUUID() },
              dispatchMode: "new",
            })
          : input.prepared;
      if (batch.fresh && used.has(prepared.environmentId)) {
        throw new Error(resolve(msg("Could not open the sandbox.")));
      }
      used.add(prepared.environmentId);
      const started = await dispatchSandboxModel({
        ...input,
        prepared,
        payload: {
          ...payload,
          selectedModelSelection: target.selection,
          selectedProviderDriverKind: target.driver,
          outgoingMessageText: target.text,
        },
      });
      if (started) pending.delete(target);
    } catch (error) {
      if (controller.signal.aborted) break;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: resolve(msg`Could not start ${{ model: target.selection.model }}`),
          description:
            thrownErrorMessage(error, resolve) ??
            resolve(msg("Could not start thread inside sandbox.")),
        }),
      );
    }
  }
  entry.queuedPayload = null;
  updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
  if (pending.size === 0) {
    releaseDraftAttachments(payload.attachments);
  } else {
    const store = useComposerDraftStore.getState();
    const restoreFailedDraft = () => {
      appAtomRegistry.set(
        draftFanoutSelectionsAtom(batch.routeKey),
        Array.from(pending, (target) => target.selection),
      );
      payload.restoreDraft();
    };
    if (composerDraftHasUserContent(store.getComposerDraft(draftTarget))) {
      offerFanoutRecovery({
        m: resolve,
        draftId: typeof draftTarget === "string" ? draftTarget : store.getDraftIdByRef(draftTarget),
        composerDraftTarget: draftTarget,
        sendInFlightRef: draftSendState(batch.routeKey).sendInFlight,
        restoreFailedDraft,
        openDraft: (draftId) =>
          void entry.liveNavigate?.({ to: "/draft/$draftId", params: { draftId } }),
      });
    } else {
      restoreFailedDraft();
    }
  }
  reportFanoutStarts(batch.targets.length - pending.size, resolve);
  return pending.size === 0;
}

async function dispatchSandboxModel(input: PreparedPrompt): Promise<boolean> {
  const { prepared, ownerKey, entry, draftTarget, currentBranch, payload, controller, resolve } =
    input;

  if (controller.signal.aborted) {
    throw new SandboxCancelledError({});
  }

  let providers = readEnvironmentProviders(prepared.environmentId) ?? [];
  const preferredProviderQuery = {
    preferredSelection: payload.selectedModelSelection,
    preferredDriver: payload.selectedProviderDriverKind,
    requireExactModel: Boolean(payload.multiple),
  };
  if (!areSandboxProvidersSettled(providers, preferredProviderQuery)) {
    const stageLabel = resolve(
      msg`Checking providers in ${{ sandbox: shownSandboxName(prepared.sandboxName) }}…`,
    );
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      phase: "connecting",
      stageLabel,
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
    const providerLabel =
      providerNeedingSignIn.displayName?.trim() ||
      PROVIDER_DISPLAY_NAMES[providerNeedingSignIn.driver] ||
      String(providerNeedingSignIn.instanceId);
    const stageLabel = resolve(
      msg`Waiting for ${{ provider: providerLabel }} sign-in in ${{ sandbox: shownSandboxName(prepared.sandboxName) }}…`,
    );
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      phase: "waiting_auth",
      stageLabel,
      sandboxName: prepared.sandboxName,
      hasQueuedPrompt: true,
      error: null,
      authRequest: {
        environmentId: prepared.environmentId,
        environmentLabel: prepared.sandboxName,
        instanceId: providerNeedingSignIn.instanceId,
        providerName: providerLabel,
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
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      authRequest: null,
    }));
    providers = readEnvironmentProviders(prepared.environmentId) ?? providers;
  }

  const resolvedModel = resolveSandboxModelSelection(
    {
      providers,
      preferredSelection: payload.selectedModelSelection,
      preferredDriver: payload.selectedProviderDriverKind,
      rawMessageText: payload.rawMessageText,
      defaultOutgoingText: payload.outgoingMessageText,
      requireExactModel: Boolean(payload.multiple),
    },
    resolve,
  );
  if (!resolvedModel.ok) {
    throw new Error(resolvedModel.error);
  }

  const stageLabel = resolve(
    msg`Starting thread in ${{ sandbox: shownSandboxName(prepared.sandboxName) }}…`,
  );
  updateSandboxDispatchState(ownerKey, (previous) => ({
    ...previous,
    phase: "dispatching",
    stageLabel,
    sandboxName: prepared.sandboxName,
    hasQueuedPrompt: true,
    error: null,
  }));

  const sandboxConfig =
    appAtomRegistry.get(environmentServerConfigsAtom).get(prepared.environmentId) ?? null;
  if (payload.multiple && !sandboxConfig?.environment.capabilities.requiredWorktreeBootstrap) {
    throw new Error(resolve(msg("Update this server before starting multiple models.")));
  }
  const fileBlockReason = fileAttachmentCapabilityBlockReason({
    files: payload.files,
    environmentId: prepared.environmentId,
    attachmentUploadsCapabilityKnown: sandboxConfig !== null,
    supportsAttachmentUploads: sandboxConfig !== null,
    maxFileAttachmentBytes:
      sandboxConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
    indirectRoute: null,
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
    await raceWithAbort(
      awaitAttachmentUploads(payload.attachments.map((attachment) => attachment.id)),
      controller.signal,
    );
  }

  const uploadedAttachments =
    payload.attachments.length > 0
      ? await raceWithAbort(
          prepareTurnAttachments({
            environmentId: prepared.environmentId,
            attachments: payload.attachments,
            usesAttachmentUploads: sandboxConfig !== null,
            draftTarget,
          }),
          controller.signal,
        )
      : [];

  const resolvedThreadContexts = await raceWithAbort(
    resolveSharedThreadContextsForEnvironment({
      targetEnvironmentId: prepared.environmentId,
      explicitLinkedEnvironments: readCachedLinkedEnvironments(prepared.environmentId),
      text: resolvedModel.text,
      threadContexts: payload.threadContexts,
    }),
    controller.signal,
  );

  const createdAt = new Date().toISOString();
  const messageContext = payload.buildOutgoingMessageContext(
    boundAttachmentIds(uploadedAttachments, payload.attachments),
    resolvedThreadContexts,
  );
  const explicitSandboxBranch =
    payload.sandboxBranch ??
    resolveSandboxTargetExplicitBranch(payload.sandboxTarget, currentBranch);

  let createThreadBranch: string | null = null;
  let prepareWorktree:
    | {
        readonly requireWorktree?: boolean;
        readonly projectCwd: string;
        readonly baseBranch: string;
        readonly startFromOrigin?: boolean;
      }
    | undefined;

  if (payload.envMode === "worktree") {
    const stageLabel = resolve(
      msg`Preparing worktree in ${{ sandbox: shownSandboxName(prepared.sandboxName) }}…`,
    );
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      phase: "dispatching",
      stageLabel,
      sandboxName: prepared.sandboxName,
      hasQueuedPrompt: true,
      error: null,
    }));
    const worktreePlan = await prepareSandboxWorktreeBootstrap({
      prepared,
      requestedBranch: explicitSandboxBranch,
      startFromOrigin: payload.startFromOrigin,
      signal: controller.signal,
    });
    createThreadBranch = worktreePlan.baseBranch;
    prepareWorktree = {
      ...(payload.multiple ? { requireWorktree: true } : {}),
      projectCwd: prepared.project.workspaceRoot,
      baseBranch: worktreePlan.baseBranch,
      ...(worktreePlan.startFromOrigin ? { startFromOrigin: true } : {}),
    };
  } else if (payload.sandboxTarget.mode === "existing" && explicitSandboxBranch) {
    await switchSandboxBranchIfNeeded({
      prepared,
      requestedBranch: explicitSandboxBranch,
      signal: controller.signal,
      resolve,
    });
  }

  if (!readEnvironmentScope(prepared.environmentId, AuthOrchestrationOperateScope)) {
    throw new Error(resolve(msg("This connection cannot start threads in the sandbox.")));
  }

  const start = (targetThreadId: ThreadId) =>
    runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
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
              branch: createThreadBranch,
              worktreePath: null,
              createdAt,
            },
            ...(prepareWorktree
              ? {
                  prepareWorktree,
                  runSetupScript: true,
                }
              : {}),
          },
          createdAt,
        },
      },
      {
        label: threadEnvironment.startTurn.label,
        reportFailure: false,
      },
    );
  if (payload.multiple) {
    const { routeKey } = payload.multiple;
    return startFanoutThread({
      retryKey: sandboxRetryKey(payload, payload.selectedModelSelection),
      model: payload.selectedModelSelection.model,
      uncertainSubmissions: draftSendState(routeKey).uncertainSubmissions.current,
      start,
      openThread: (id) =>
        void entry.liveNavigate?.({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(prepared.environmentId, id)),
        }),
    });
  }
  const targetThreadId = newThreadId();
  const startResult = await raceWithAbort(start(targetThreadId), controller.signal);
  if (startResult._tag === "Failure") {
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(startResult), resolve) ??
        resolve(msg("Could not start thread inside sandbox.")),
    );
  }

  entry.queuedPayload = null;
  releaseDraftAttachments(payload.attachments);
  const threadRef = scopeThreadRef(prepared.environmentId, targetThreadId);
  const store = useComposerDraftStore.getState();
  const promotedDraft =
    typeof draftTarget === "string" && store.getDraftSession(draftTarget) !== null;
  if (promotedDraft) {
    const hasFollowUpDraft = composerDraftHasUserContent(store.getComposerDraft(draftTarget));
    store.markDraftThreadPromoting(draftTarget, threadRef);
    store.finalizePromotedDraftThread(draftTarget, { transferComposer: hasFollowUpDraft });
  } else {
    setDraftSandboxTargetInStore(draftTarget, { mode: "local" });
  }
  updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);

  if (entry.isActiveOwner() && entry.liveNavigate) {
    if (resolvedModel.fallbackNotice) {
      toastManager.add({
        type: "info",
        title: resolve(msg`Started in ${{ sandbox: shownSandboxName(prepared.sandboxName) }}`),
        description: resolvedModel.fallbackNotice,
      });
    }
    await entry.liveNavigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
      ...(promotedDraft ? { replace: true } : {}),
    });
  } else {
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: resolve(msg`Started in ${{ sandbox: shownSandboxName(prepared.sandboxName) }}`),
        ...(resolvedModel.fallbackNotice ? { description: resolvedModel.fallbackNotice } : {}),
        ...(entry.liveNavigate
          ? {
              actionProps: {
                children: resolve(msg("Open")),
                onClick: () => {
                  void entry.liveNavigate?.({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(threadRef),
                  });
                },
              },
            }
          : {}),
      }),
    );
  }
  return true;
}

async function applyPreparedSandboxToDraft(input: PreparedSandboxDispatch): Promise<boolean> {
  const {
    prepared,
    ownerKey,
    entry,
    draftTarget,
    currentBranch,
    sandboxTarget,
    controller,
    resolve,
  } = input;

  const initialQueued = entry.queuedPayload;
  if (initialQueued !== null) {
    entry.launchInFlight = false;
    return await dispatchPreparedPromptToSandbox({ ...input, payload: initialQueued });
  }

  const store = useComposerDraftStore.getState();
  const resolvedDraftId =
    typeof draftTarget === "string" ? draftTarget : store.getDraftIdByRef(draftTarget);
  const currentDraft = resolvedDraftId ? store.getDraftSession(resolvedDraftId) : null;
  const projectRef = scopeProjectRef(prepared.environmentId, prepared.project.id);

  let workspace: { envMode?: DraftThreadEnvMode; startFromOrigin?: boolean } = {};
  let nextBranch: string | null = null;

  if (resolvedDraftId && currentDraft && !currentDraft.promotedTo) {
    workspace = await retargetDraftWorkspace(
      {
        ...(currentDraft.workspaceExplicit !== undefined
          ? { workspaceExplicit: currentDraft.workspaceExplicit }
          : {}),
        worktreePath: null,
      },
      projectRef,
      controller.signal,
    ).catch((error) => {
      if (controller.signal.aborted || isSandboxCancelledError(error)) {
        throw new SandboxCancelledError({});
      }
      return {};
    });
    if (controller.signal.aborted) {
      throw new SandboxCancelledError({});
    }
    const nextEnvMode = workspace.envMode ?? currentDraft.envMode ?? "local";
    const explicitBranch = resolveSandboxTargetExplicitBranch(sandboxTarget, currentBranch);
    if (sandboxTarget.mode === "existing" && nextEnvMode === "local" && explicitBranch) {
      await switchSandboxBranchIfNeeded({
        prepared,
        requestedBranch: explicitBranch,
        signal: controller.signal,
        resolve,
      });
    }
    nextBranch = nextEnvMode === "worktree" ? explicitBranch : null;
  }

  // Re-check after awaiting workspace/branch preparation so a prompt queued at the
  // last moment never gets dropped into a silent retarget.
  const lateQueued = entry.queuedPayload;
  if (lateQueued !== null) {
    entry.launchInFlight = false;
    setDraftSandboxTargetInStore(draftTarget, {
      mode: "existing",
      sandboxName: prepared.sandboxName,
      ...(sandboxTarget.profile ? { profile: sandboxTarget.profile } : {}),
    });
    return await dispatchPreparedPromptToSandbox({ ...input, payload: lateQueued });
  }

  if (resolvedDraftId && currentDraft && !currentDraft.promotedTo) {
    carryFanoutSelections(currentDraft, prepared.environmentId);
    store.setDraftThreadContext(resolvedDraftId, {
      projectRef,
      environmentSelection: "manual",
      loadBalancedEnvironmentId: null,
      sandboxTarget: null,
      branch: nextBranch,
      worktreePath: null,
      ...workspace,
    });
    seedDraftModelSelection(resolvedDraftId, projectRef);
  } else {
    setDraftSandboxTargetInStore(draftTarget, {
      mode: "existing",
      sandboxName: prepared.sandboxName,
      ...(sandboxTarget.profile ? { profile: sandboxTarget.profile } : {}),
    });
  }

  updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
  toastManager.add({
    type: "success",
    title: resolve(msg`Sandbox ${{ sandbox: shownSandboxName(prepared.sandboxName) }} is ready`),
    description: resolve(msg("Prompts sent from this draft will run in this sandbox.")),
  });
  return true;
}

async function executePromptDispatchToSandbox(input: {
  readonly ownerKey: string;
  readonly entry: SandboxDispatchEntry;
  readonly environmentId: EnvironmentId;
  readonly sourceProject: EnvironmentProject | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly initialPayload: SandboxComposerSendPayload;
  readonly resolve: MessageResolver;
}): Promise<boolean> {
  const {
    ownerKey,
    entry,
    environmentId,
    sourceProject,
    draftTarget,
    currentBranch,
    repoUrl,
    initialPayload,
    resolve,
  } = input;

  if (entry.inFlight) return false;
  entry.inFlight = true;
  entry.launchInFlight = false;
  entry.queuedPayload = initialPayload;
  const controller = new AbortController();
  entry.controller = controller;

  const dispatchMode: SandboxDispatchMode =
    initialPayload.sandboxTarget.mode === "new" ? "new" : "existing";
  const reusablePrepared =
    initialPayload.sandboxTarget.mode === "existing" && initialPayload.sandboxTarget.sandboxName
      ? findReusablePreparedSandbox({
          sandboxName: initialPayload.sandboxTarget.sandboxName,
          cached: entry.preparedByName.get(initialPayload.sandboxTarget.sandboxName),
        })
      : null;

  updateSandboxDispatchState(ownerKey, {
    ...IDLE_SANDBOX_DISPATCH_STATE,
    phase: reusablePrepared ? "connecting" : "ensuring",
    mode: dispatchMode,
    stageLabel: reusablePrepared
      ? resolve(msg`Checking sandbox ${reusablePrepared.sandboxName}…`)
      : initialPayload.sandboxTarget.mode === "new"
        ? resolve(msg("Creating and booting sandbox…"))
        : resolve(msg("Connecting to sandbox…")),
    sandboxName: reusablePrepared?.sandboxName ?? initialPayload.sandboxTarget.sandboxName ?? null,
    hasQueuedPrompt: true,
    queuedPromptPreview: formatQueuedPromptPreview(
      initialPayload.rawMessageText,
      initialPayload.queuedAttachmentCount,
      resolve,
    ),
    queuedAttachmentCount: initialPayload.queuedAttachmentCount,
  });

  try {
    let prepared = reusablePrepared;
    if (
      prepared === null &&
      initialPayload.sandboxTarget.mode === "existing" &&
      initialPayload.sandboxTarget.sandboxName
    ) {
      prepared = await tryReuseConnectedSandboxWorkspace({
        sandboxName: initialPayload.sandboxTarget.sandboxName,
        sourceEnvironmentId: environmentId,
        sourceProject,
        repoUrl,
        signal: controller.signal,
      });
      if (prepared !== null) {
        entry.preparedByName.set(prepared.sandboxName, prepared);
      }
    }
    if (prepared === null) {
      prepared = await ensureAndPrepareSandbox({
        ownerKey,
        environmentId,
        sourceProject,
        currentBranch,
        repoUrl,
        sandboxTarget: initialPayload.multiple?.fresh
          ? { ...initialPayload.sandboxTarget, nameSeed: randomUUID() }
          : initialPayload.sandboxTarget,
        dispatchMode,
        controller,
        resolve,
      });
      entry.preparedByName.set(prepared.sandboxName, prepared);
      if (!initialPayload.multiple?.fresh) {
        promoteNewSandboxTargetToExisting({
          draftTarget,
          sandboxTarget: initialPayload.sandboxTarget,
          sandboxName: prepared.sandboxName,
        });
      }
    }

    return await applyPreparedSandboxToDraft({
      ...input,
      prepared,
      sandboxTarget: initialPayload.sandboxTarget,
      controller,
      resolve,
    });
  } catch (error) {
    if (isSandboxCancelledError(error) || controller.signal.aborted) {
      const pendingPayload = entry.queuedPayload;
      entry.queuedPayload = null;
      if (pendingPayload !== null) {
        restoreQueuedPromptIfDraftEmpty(draftTarget, pendingPayload);
      }
      updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
      return false;
    }
    const pendingPayload = entry.queuedPayload;
    entry.queuedPayload = null;
    if (pendingPayload !== null) {
      restoreQueuedPromptIfDraftEmpty(draftTarget, pendingPayload);
    }
    const message =
      error instanceof Error
        ? error.message
        : resolve(msg("Could not start or dispatch prompt to sandbox."));
    const stageLabel = resolve(msg("Sandbox setup failed"));
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      phase: "error",
      stageLabel,
      hasQueuedPrompt: false,
      queuedPromptPreview: null,
      queuedAttachmentCount: 0,
      error: message,
      authRequest: null,
    }));
    return false;
  } finally {
    if (entry.controller === controller) {
      entry.controller = null;
      entry.inFlight = false;
      entry.launchInFlight = false;
      entry.queuedPayload = null;
    }
  }
}

async function executeLaunchSandboxNow(input: {
  readonly ownerKey: string;
  readonly entry: SandboxDispatchEntry;
  readonly environmentId: EnvironmentId;
  readonly sourceProject: EnvironmentProject | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly sandboxTarget: DraftSandboxTarget;
  readonly resolve: MessageResolver;
}): Promise<boolean> {
  const {
    ownerKey,
    entry,
    environmentId,
    sourceProject,
    draftTarget,
    currentBranch,
    repoUrl,
    sandboxTarget,
    resolve,
  } = input;

  if (entry.inFlight || sandboxTarget.mode === "local") return false;
  entry.inFlight = true;
  entry.launchInFlight = true;
  entry.queuedPayload = null;
  const controller = new AbortController();
  entry.controller = controller;

  const dispatchMode: SandboxDispatchMode = sandboxTarget.mode === "new" ? "new" : "existing";
  updateSandboxDispatchState(ownerKey, {
    ...IDLE_SANDBOX_DISPATCH_STATE,
    phase: "ensuring",
    mode: dispatchMode,
    stageLabel:
      sandboxTarget.mode === "new"
        ? resolve(msg("Creating and booting sandbox…"))
        : resolve(msg("Connecting to sandbox…")),
    sandboxName: sandboxTarget.sandboxName ?? null,
  });

  try {
    let prepared =
      sandboxTarget.mode === "existing" && sandboxTarget.sandboxName
        ? (findReusablePreparedSandbox({
            sandboxName: sandboxTarget.sandboxName,
            cached: entry.preparedByName.get(sandboxTarget.sandboxName),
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
        ownerKey,
        environmentId,
        sourceProject,
        currentBranch,
        repoUrl,
        sandboxTarget,
        dispatchMode,
        controller,
        resolve,
      });
    }
    if (controller.signal.aborted) {
      throw new SandboxCancelledError({});
    }
    entry.preparedByName.set(prepared.sandboxName, prepared);
    promoteNewSandboxTargetToExisting({
      draftTarget,
      sandboxTarget,
      sandboxName: prepared.sandboxName,
    });

    return await applyPreparedSandboxToDraft({
      ...input,
      prepared,
      controller,
      resolve,
    });
  } catch (error) {
    if (isSandboxCancelledError(error) || controller.signal.aborted) {
      const pendingPayload = entry.queuedPayload;
      entry.queuedPayload = null;
      if (pendingPayload !== null) {
        restoreQueuedPromptIfDraftEmpty(draftTarget, pendingPayload);
      }
      updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
      return false;
    }
    const pendingPayload = entry.queuedPayload;
    entry.queuedPayload = null;
    if (pendingPayload !== null) {
      restoreQueuedPromptIfDraftEmpty(draftTarget, pendingPayload);
    }
    const message =
      error instanceof Error ? error.message : resolve(msg("Could not launch sandbox."));
    const stageLabel = resolve(msg("Sandbox launch failed"));
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      phase: "error",
      stageLabel,
      hasQueuedPrompt: false,
      queuedPromptPreview: null,
      queuedAttachmentCount: 0,
      error: message,
      authRequest: null,
    }));
    return false;
  } finally {
    if (entry.controller === controller) {
      entry.controller = null;
      entry.inFlight = false;
      entry.launchInFlight = false;
      entry.queuedPayload = null;
    }
  }
}

function cancelSandboxDispatch(ownerKey: string, draftTarget: ComposerThreadTarget): void {
  const entry = getSandboxDispatchEntry(ownerKey);
  const controller = entry.controller;
  const pendingPayload = entry.queuedPayload;
  const pendingWakePayload = entry.queuedWakePayload;
  if (pendingPayload?.multiple) {
    controller?.abort();
    return;
  }
  entry.controller = null;
  entry.inFlight = false;
  entry.launchInFlight = false;
  entry.queuedPayload = null;
  entry.queuedWakePayload = null;
  controller?.abort();
  updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
  if (pendingPayload !== null) {
    restoreQueuedPromptIfDraftEmpty(draftTarget, pendingPayload);
  }
  if (pendingWakePayload !== null) {
    restoreQueuedPromptIfDraftEmpty(draftTarget, pendingWakePayload);
  }
}

function dismissSandboxDispatch(ownerKey: string): void {
  if (isSandboxDispatchBusy(readSandboxDispatchState(ownerKey).phase)) return;
  updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
}

function editQueuedSandboxPrompt(ownerKey: string, draftTarget: ComposerThreadTarget): void {
  const entry = getSandboxDispatchEntry(ownerKey);
  const currentState = readSandboxDispatchState(ownerKey);
  const pendingPayload = entry.queuedPayload;
  const pendingWakePayload = entry.queuedWakePayload;
  if (
    !entry.inFlight ||
    (pendingPayload === null && pendingWakePayload === null) ||
    (currentState.phase !== "ensuring" &&
      currentState.phase !== "connecting" &&
      currentState.phase !== "opening_project")
  ) {
    return;
  }
  if (pendingPayload !== null) {
    entry.queuedPayload = null;
    entry.launchInFlight = true;
  }
  if (pendingWakePayload !== null) {
    entry.queuedWakePayload = null;
  }
  updateSandboxDispatchState(ownerKey, (previous) => ({
    ...previous,
    hasQueuedPrompt: false,
    queuedPromptPreview: null,
    queuedAttachmentCount: 0,
  }));
  if (pendingPayload !== null) {
    restoreQueuedPromptIfDraftEmpty(draftTarget, pendingPayload);
  }
  if (pendingWakePayload !== null) {
    restoreQueuedPromptIfDraftEmpty(draftTarget, pendingWakePayload);
  }
}

function enqueueOrDispatchSandboxPrompt(input: {
  readonly ownerKey: string;
  readonly environmentId: EnvironmentId;
  readonly sourceProject: EnvironmentProject | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly payload: SandboxComposerSendPayload;
  readonly resolve: MessageResolver;
}): Promise<boolean> {
  const { ownerKey, payload, resolve } = input;
  const entry = getSandboxDispatchEntry(ownerKey);
  // Check before provisioning a new machine. The original toast opens the uncertain thread
  // on the sandbox where it may have started and lets the user explicitly allow a retry.
  if (payload.multiple) {
    const uncertain = draftSendState(payload.multiple.routeKey).uncertainSubmissions.current;
    if (
      uncertain.size &&
      payload.multiple.targets.some(({ selection }) =>
        uncertain.has(sandboxRetryKey(payload, selection)),
      )
    ) {
      toastManager.add({
        type: "error",
        title: resolve(
          msg(
            "The previous request may have started. Open its thread to check before sending again.",
          ),
        ),
      });
      return Promise.resolve(false);
    }
  }
  if (entry.inFlight) {
    if (entry.launchInFlight && entry.queuedPayload === null) {
      payload.composerClearOnSuccess();
      entry.queuedPayload = payload;
      updateSandboxDispatchState(ownerKey, (previous) => ({
        ...previous,
        hasQueuedPrompt: true,
        queuedPromptPreview: formatQueuedPromptPreview(
          payload.rawMessageText,
          payload.queuedAttachmentCount,
          resolve,
        ),
        queuedAttachmentCount: payload.queuedAttachmentCount,
        error: null,
      }));
      return Promise.resolve(true);
    }
    return Promise.resolve(false);
  }

  payload.composerClearOnSuccess();
  void executePromptDispatchToSandbox({
    ownerKey,
    entry,
    environmentId: input.environmentId,
    sourceProject: input.sourceProject,
    draftTarget: input.draftTarget,
    currentBranch: input.currentBranch,
    repoUrl: input.repoUrl,
    initialPayload: payload,
    resolve,
  });
  return Promise.resolve(true);
}

async function dispatchWakePromptToExistingThread(input: {
  readonly ownerKey: string;
  readonly entry: SandboxDispatchEntry;
  readonly draftTarget: ComposerThreadTarget;
  readonly sandboxName: string;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly payload: SandboxWakeSendPayload;
  readonly controller: AbortController;
  readonly resolve: MessageResolver;
}): Promise<boolean> {
  const {
    ownerKey,
    entry,
    draftTarget,
    sandboxName,
    sandboxEnvironmentId,
    payload,
    controller,
    resolve,
  } = input;

  let providers = readEnvironmentProviders(sandboxEnvironmentId) ?? [];
  const preferredProviderQuery = {
    preferredSelection: payload.selectedModelSelection,
    preferredDriver: payload.selectedProviderDriverKind,
  };
  if (!areSandboxProvidersSettled(providers, preferredProviderQuery)) {
    providers = await waitForSandboxProvidersSettled(
      sandboxEnvironmentId,
      controller.signal,
      preferredProviderQuery,
    );
  }
  if (controller.signal.aborted) {
    throw new SandboxCancelledError({});
  }

  const providerNeedingSignIn = findSandboxProviderNeedingSignIn({
    providers,
    preferredSelection: payload.selectedModelSelection,
    preferredDriver: payload.selectedProviderDriverKind,
  });
  if (
    providerNeedingSignIn !== null &&
    readEnvironmentScope(sandboxEnvironmentId, AuthProvidersManageScope)
  ) {
    const providerLabel =
      providerNeedingSignIn.displayName?.trim() ||
      PROVIDER_DISPLAY_NAMES[providerNeedingSignIn.driver] ||
      String(providerNeedingSignIn.instanceId);
    const stageLabel = resolve(
      msg`Waiting for ${{ provider: providerLabel }} sign-in in ${{ sandbox: shownSandboxName(sandboxName) }}…`,
    );
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      phase: "waiting_auth",
      stageLabel,
      sandboxName,
      hasQueuedPrompt: true,
      error: null,
      authRequest: {
        environmentId: sandboxEnvironmentId,
        environmentLabel: sandboxName,
        instanceId: providerNeedingSignIn.instanceId,
        providerName: providerLabel,
        queuedPrompt: true,
      },
    }));
    await waitForEnvironmentProviderSignIn({
      environmentId: sandboxEnvironmentId,
      instanceId: providerNeedingSignIn.instanceId,
      signal: controller.signal,
    });
    if (controller.signal.aborted) {
      throw new SandboxCancelledError({});
    }
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      authRequest: null,
    }));
    providers = readEnvironmentProviders(sandboxEnvironmentId) ?? providers;
  }

  const resolvedModel = resolveSandboxModelSelection(
    {
      providers,
      preferredSelection: payload.selectedModelSelection,
      preferredDriver: payload.selectedProviderDriverKind,
      rawMessageText: payload.rawMessageText,
      defaultOutgoingText: payload.outgoingMessageText,
    },
    resolve,
  );
  if (!resolvedModel.ok) {
    throw new Error(resolvedModel.error);
  }

  const stageLabel = resolve(msg("Sending…"));
  updateSandboxDispatchState(ownerKey, (previous) => ({
    ...previous,
    phase: "dispatching",
    stageLabel,
    sandboxName,
    hasQueuedPrompt: true,
    error: null,
  }));

  const sandboxConfig =
    appAtomRegistry.get(environmentServerConfigsAtom).get(sandboxEnvironmentId) ?? null;
  const fileBlockReason = fileAttachmentCapabilityBlockReason({
    files: payload.files,
    environmentId: sandboxEnvironmentId,
    attachmentUploadsCapabilityKnown: sandboxConfig !== null,
    supportsAttachmentUploads: sandboxConfig !== null,
    maxFileAttachmentBytes:
      sandboxConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
    indirectRoute: null,
  });
  if (fileBlockReason !== null) {
    throw new Error(fileBlockReason);
  }

  if (payload.attachments.length > 0) {
    for (const attachment of payload.attachments) {
      const upload = readAttachmentUpload(attachment.id);
      if (upload?.status !== "ready" || upload.environmentId !== sandboxEnvironmentId) {
        startAttachmentUpload({
          environmentId: sandboxEnvironmentId,
          image: attachment,
          force: true,
          draftTarget,
        });
      }
    }
    await raceWithAbort(
      awaitAttachmentUploads(payload.attachments.map((attachment) => attachment.id)),
      controller.signal,
    );
  }

  const uploadedAttachments =
    payload.attachments.length > 0
      ? await raceWithAbort(
          prepareTurnAttachments({
            environmentId: sandboxEnvironmentId,
            attachments: payload.attachments,
            usesAttachmentUploads: sandboxConfig !== null,
            draftTarget,
          }),
          controller.signal,
        )
      : [];

  const resolvedThreadContexts = await raceWithAbort(
    resolveSharedThreadContextsForEnvironment({
      targetEnvironmentId: sandboxEnvironmentId,
      explicitLinkedEnvironments: readCachedLinkedEnvironments(sandboxEnvironmentId),
      text: resolvedModel.text,
      threadContexts: payload.threadContexts,
    }),
    controller.signal,
  );

  if (!readEnvironmentScope(sandboxEnvironmentId, AuthOrchestrationOperateScope)) {
    throw new Error(resolve(msg("This connection cannot change threads.")));
  }

  const messageContext = payload.buildOutgoingMessageContext(
    boundAttachmentIds(uploadedAttachments, payload.attachments),
    resolvedThreadContexts,
  );
  const startResult = await raceWithAbort(
    runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId: sandboxEnvironmentId,
        input: {
          threadId: payload.threadId,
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
          dispatchMode: payload.dispatchMode,
          createdAt: new Date().toISOString(),
        },
      },
      {
        label: threadEnvironment.startTurn.label,
        reportFailure: false,
      },
    ),
    controller.signal,
  );

  if (startResult._tag === "Failure") {
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(startResult), resolve) ??
        resolve(msg("Could not start or dispatch prompt to sandbox.")),
    );
  }

  entry.queuedWakePayload = null;
  releaseDraftAttachments(payload.attachments);
  updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
  return true;
}

async function executeWakeExistingSandbox(input: {
  readonly ownerKey: string;
  readonly hostEnvironmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  readonly sandboxName: string;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly payload?: SandboxWakeSendPayload | undefined;
  readonly resolve: MessageResolver;
}): Promise<boolean> {
  const { ownerKey, draftTarget, payload, resolve } = input;
  const entry = getSandboxDispatchEntry(ownerKey);
  if (entry.inFlight) {
    if (payload && entry.queuedWakePayload === null) {
      payload.composerClearOnSuccess();
      entry.queuedWakePayload = payload;
      updateSandboxDispatchState(ownerKey, (previous) => ({
        ...previous,
        hasQueuedPrompt: true,
        queuedPromptPreview: formatQueuedPromptPreview(
          payload.rawMessageText,
          payload.queuedAttachmentCount,
          resolve,
        ),
        queuedAttachmentCount: payload.queuedAttachmentCount,
        error: null,
      }));
      return true;
    }
    return false;
  }
  entry.inFlight = true;
  entry.launchInFlight = false;
  entry.queuedPayload = null;
  entry.queuedWakePayload = payload ?? null;
  if (payload) {
    payload.composerClearOnSuccess();
  }
  const controller = new AbortController();
  entry.controller = controller;

  updateSandboxDispatchState(ownerKey, {
    ...IDLE_SANDBOX_DISPATCH_STATE,
    phase: "ensuring",
    mode: "wake",
    stageLabel: resolve(msg`Waking sandbox ${{ sandbox: shownSandboxName(input.sandboxName) }}…`),
    sandboxName: input.sandboxName,
    hasQueuedPrompt: Boolean(payload),
    queuedPromptPreview: payload
      ? formatQueuedPromptPreview(payload.rawMessageText, payload.queuedAttachmentCount, resolve)
      : null,
    queuedAttachmentCount: payload?.queuedAttachmentCount ?? 0,
  });

  try {
    await wakeExistingSandboxEnvironment({
      hostEnvironmentId: input.hostEnvironmentId,
      sandboxName: input.sandboxName,
      sandboxEnvironmentId: input.sandboxEnvironmentId,
      waitForProviders: false,
      signal: controller.signal,
      onEvent: (event) => {
        updateSandboxDispatchState(ownerKey, (previous) => ({
          ...previous,
          stageLabel: event.message || previous.stageLabel,
          logs: appendSandboxLogLine(previous.logs, event.logLine),
        }));
      },
      onStage: (stage, label) => {
        updateSandboxDispatchState(ownerKey, (previous) => ({
          ...previous,
          phase: stage,
          stageLabel: label,
        }));
      },
    });
    const activeWakePayload = entry.queuedWakePayload;
    if (activeWakePayload !== null) {
      return await dispatchWakePromptToExistingThread({
        ownerKey,
        entry,
        draftTarget,
        sandboxName: input.sandboxName,
        sandboxEnvironmentId: input.sandboxEnvironmentId,
        payload: activeWakePayload,
        controller,
        resolve,
      });
    }
    updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
    return true;
  } catch (error) {
    const pendingWakePayload = entry.queuedWakePayload;
    entry.queuedWakePayload = null;
    if (pendingWakePayload !== null) {
      restoreQueuedPromptIfDraftEmpty(draftTarget, pendingWakePayload);
    }
    if (isSandboxCancelledError(error) || controller.signal.aborted) {
      updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
      return false;
    }
    const message =
      error instanceof Error ? error.message : resolve(msg("Could not wake sandbox."));
    const stageLabel = resolve(msg("Could not wake sandbox"));
    updateSandboxDispatchState(ownerKey, (previous) => ({
      ...previous,
      phase: "error",
      stageLabel,
      hasQueuedPrompt: false,
      queuedPromptPreview: null,
      queuedAttachmentCount: 0,
      error: message,
      authRequest: null,
    }));
    return false;
  } finally {
    if (entry.controller === controller) {
      entry.controller = null;
      entry.inFlight = false;
      entry.launchInFlight = false;
      entry.queuedPayload = null;
      entry.queuedWakePayload = null;
    }
  }
}

export function useSandboxDispatch(input: {
  readonly environmentId: EnvironmentId;
  readonly sourceProject: EnvironmentProject | null;
  readonly draftTarget: ComposerThreadTarget;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly isCurrentRouteOwner: () => boolean;
}) {
  const { environmentId, sourceProject, draftTarget, currentBranch, repoUrl, isCurrentRouteOwner } =
    input;
  const navigate = useNavigate();
  const messages = useMessages();
  const ownerKey = draftTargetOwnerKey(draftTarget);
  const state = useSandboxDispatchState(ownerKey);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps module-scoped dispatch navigation synced with the mounted route owner
  useLayoutEffect(
    () =>
      registerSandboxDispatchOwner(ownerKey, {
        liveNavigate: (opts) => navigate(opts),
        isActiveOwner: isCurrentRouteOwner,
      }),
    [isCurrentRouteOwner, navigate, ownerKey],
  );

  const busy = isSandboxDispatchBusy(state.phase);
  const canQueuePrompt = canQueueSandboxPrompt(state);

  const cancel = () => cancelSandboxDispatch(ownerKey, draftTarget);
  const dismiss = () => dismissSandboxDispatch(ownerKey);
  const editQueuedPrompt = () => {
    if (getSandboxDispatchEntry(ownerKey).queuedPayload?.multiple) cancel();
    else editQueuedSandboxPrompt(ownerKey, draftTarget);
  };

  const dispatchPromptToSandbox = (payload: SandboxComposerSendPayload): Promise<boolean> =>
    enqueueOrDispatchSandboxPrompt({
      ownerKey,
      environmentId,
      sourceProject,
      draftTarget,
      currentBranch,
      repoUrl,
      payload,
      resolve: messages,
    });

  const launchSandboxNow = (sandboxTarget: DraftSandboxTarget) =>
    executeLaunchSandboxNow({
      ownerKey,
      entry: getSandboxDispatchEntry(ownerKey),
      environmentId,
      sourceProject,
      draftTarget,
      currentBranch,
      repoUrl,
      sandboxTarget,
      resolve: messages,
    });

  const wakeExistingSandbox = (wakeInput: {
    readonly sandboxName: string;
    readonly sandboxEnvironmentId: EnvironmentId;
    readonly payload?: SandboxWakeSendPayload | undefined;
  }): Promise<boolean> =>
    executeWakeExistingSandbox({
      ownerKey,
      hostEnvironmentId: environmentId,
      draftTarget,
      ...wakeInput,
      resolve: messages,
    });

  return {
    state,
    busy,
    canQueuePrompt,
    cancel,
    dismiss,
    editQueuedPrompt,
    dispatchPromptToSandbox,
    launchSandboxNow,
    wakeExistingSandbox,
  };
}
