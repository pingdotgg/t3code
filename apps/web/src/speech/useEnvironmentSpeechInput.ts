import { useAtomValue } from "@effect/atom-react";
import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  getSpeechModelDownloadOutcome,
  prewarmEnvironmentSpeech,
  retriesKeptDictation,
  selectEnvironmentSpeechModel,
  speechModelDownloadErrorDetail,
  type VoiceDraftSnapshot,
  VoiceTranscriptionError,
  voiceDestinationDisconnected,
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import type {
  EnvironmentPresentation as BaseEnvironmentPresentation,
  PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  CLOUD_SPEECH_LABELS,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
  type SpeechBenchmarkTier,
} from "@t3tools/contracts/speech";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { chooseSetupSpeechModel } from "@t3tools/shared/speech";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import type { AttachmentAddition } from "@t3tools/client-runtime/state/attachments";
import { useMessages, msg, useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { toastManager } from "../components/ui/toast";

import {
  getClientSettings,
  readEnvironmentSettings,
  useClientSettingsHydrated,
} from "../hooks/useSettings";
import { useIsClientHostEnvironment } from "../state/clientHostEnvironment";
import { usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { useAppleSpeechLocales } from "./appleSpeech";
import { preferredSpeechLanguages } from "./preferredSpeechLanguages";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  bindAudioGrant,
  chooseAudioDestination,
  useAudioChoice,
  useRawAudioChoice,
} from "./voiceConsent";
import {
  IDLE_VOICE_STATE,
  presentVoiceOwner,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  type VoiceInputSessionActivity,
  type VoiceInputTarget,
} from "./voiceInputSession";

/** A product name, shown untranslated. */
export const APPLE_SPEECH_LABEL = "Apple Speech";

const NULL_PRESENTATION_ATOM = Atom.make<BaseEnvironmentPresentation | null>(null);

const INITIAL_SETUP = {
  open: false,
  step: 0,
  model: null as EnvironmentSpeechModel | null,
  language: null as string | null,
  downloading: false,
  /** The download runs without the dialog and reports its progress beside the mic. */
  inline: false,
  catalogFailed: false,
  error: null as string | null,
};

// Every mounted editor shares one status probe per destination; starting a recording refreshes it.
const statusProbes = new WeakMap<PreparedConnection, Promise<EnvironmentSpeechStatus>>();
function probeSpeechStatus(prepared: PreparedConnection, refresh = false) {
  const cached = refresh ? undefined : statusProbes.get(prepared);
  if (cached) return cached;
  const probe = runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
  statusProbes.set(prepared, probe);
  probe.catch(() => {
    if (statusProbes.get(prepared) === probe) statusProbes.delete(prepared);
  });
  return probe;
}

// A mic press that granted the local destination is dropped if recording cannot start this soon.
const GRANT_RESUME_WINDOW_MS = 5_000;

const STARTING_VOICE_STATE: VoiceInputState = { ...IDLE_VOICE_STATE, phase: "preparing" };

type DraftInput = Pick<VoiceDraftSnapshot, "text" | "selection">;

export type VoiceInputPersistentDraft = {
  readonly readStoredText: () => string | null;
  readonly commitStoredText: (text: string) => void;
  readonly attachStoredAudio?:
    | ((wav: Uint8Array<ArrayBuffer>, addition: AttachmentAddition) => void)
    | undefined;
  readonly open: () => void;
};

type HookInput = {
  /** Model support gates starting a recording. The same draft can still finish it after a switch. */
  readonly acceptsAudio?: boolean;
  readonly attachAudio?:
    | ((wav: Uint8Array<ArrayBuffer>, addition: AttachmentAddition) => Promise<void>)
    | undefined;
  /** The draft's own environment. Optional transcript cleanup runs there, never on the audio destination. */
  readonly environmentId: EnvironmentId;
  /** The draft's project: its vocabulary on that environment and its name become recognition hints. */
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | null | undefined;
  readonly ownerKey: string;
  readonly disabled?: boolean | undefined;
  /**
   * Until a destination is chosen, voice input is offered and its first gesture opens Voice
   * settings. False hides it instead, for editors whose draft would not survive the navigation.
   */
  readonly offerSetup?: boolean | undefined;
  /** The editor shows a first-use model download beside its mic, so setup skips the dialog. */
  readonly inlineSetup?: boolean | undefined;
  /** False for editors that do not show live text, sparing them its updates and the stream's partial text. */
  readonly readsActivity?: boolean | undefined;
  readonly allowDraftEdits?: boolean;
  /** True for editors that draw the microphone level from this hook; each level re-renders them. */
  readonly readsLevel?: boolean | undefined;
  /** False keeps the transcript off the cleanup provider even when cleanup is on; the model test uses it. */
  readonly cleanup?: boolean | undefined;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly waitForSubmission?: VoiceInputTarget["waitForSubmission"];
  readonly readDraft: () => DraftInput;
  readonly appendBoundary?: VoiceDraftSnapshot["appendBoundary"];
  readonly commitDraft: (
    text: string,
    selection: { readonly start: number; readonly end: number },
  ) => void;
  /** Names the draft in the indicator shown while a recording's editor is off screen. */
  readonly label?: string | null | undefined;
  /** False while the editor stays mounted out of sight, so the indicator still shows. */
  readonly presented?: boolean | undefined;
  /**
   * A draft that is stored outside its editor keeps recording when the editor shows another
   * owner or unmounts; the transcript lands in the stored draft instead.
   */
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
};

/**
 * Dictation audio leaves this device only for the environment the person chose, and the
 * recording is abandoned the moment that choice changes or its connection drops. Apple Speech
 * ("device") and `localDefaultEnvironmentId`, the environment on this same machine, keep audio
 * on the device; the latter becomes a grant only on a mic press.
 */
export function useVoiceTranscriptionDestination() {
  const gt = useGT();
  const hydrated = useClientSettingsHydrated();
  const choice = useAudioChoice();
  const grant = choice === "off" ? null : choice;
  const appleSpeechAvailable = useAppleSpeechLocales().length > 0;
  const device = hydrated && grant?.destination.kind === "device";
  const environmentId =
    hydrated && grant && grant.destination.kind !== "device"
      ? grant.destination.environmentId
      : null;
  const environmentPresentationAtom =
    environmentId === null
      ? NULL_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId);
  const environmentLabel = useAtomValue(
    environmentPresentationAtom,
    (presentation) => presentation?.entry.target.label ?? null,
  );
  const disconnected = useAtomValue(environmentPresentationAtom, (presentation) =>
    voiceDestinationDisconnected(presentation?.connection.phase),
  );
  const clientHost = useIsClientHostEnvironment(environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryIsClientHost = useIsClientHostEnvironment(primaryEnvironmentId);
  const primaryTranscribes = useAtomValue(
    primaryEnvironmentId === null
      ? NULL_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(primaryEnvironmentId),
    (presentation) =>
      presentation?.serverConfig?.environment.capabilities.voiceTranscription === true,
  );
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const canDictate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const cloud = grant?.destination.kind === "cloud" ? grant.destination : undefined;
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const supported = useAtomValue(
    environmentPresentationAtom,
    (presentation) =>
      presentation?.serverConfig?.environment.capabilities[
        provider ? "cloudVoiceTranscription" : "voiceTranscription"
      ] === true,
  );
  return {
    ...(hydrated && choice === null ? { offerFirstRunSetup: true } : {}),
    ...(hydrated && choice === null && primaryIsClientHost && primaryTranscribes
      ? { localDefaultEnvironmentId: primaryEnvironmentId }
      : {}),
    // The chosen environment runs on this machine.
    ...(clientHost ? { clientHost: true } : {}),
    environmentId,
    ...(device ? { device: true, onDevice: appleSpeechAvailable } : {}),
    ...(provider ? { cloudProvider: provider } : {}),
    ...(model ? { cloudModel: model } : {}),
    grantId: grant?.id ?? null,
    label: device
      ? APPLE_SPEECH_LABEL
      : provider && environmentLabel !== null
        ? gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: environmentLabel }}`
        : environmentLabel,
    prepared: supported && canDictate ? connection : null,
    // Names the chosen environment while it is out of reach.
    ...(disconnected && environmentLabel !== null ? { disconnectedLabel: environmentLabel } : {}),
  };
}

const selectPreview = (activity: VoiceInputSessionActivity) => activity.preview;
const selectLevel = (activity: VoiceInputSessionActivity) => activity.level;

export function useEnvironmentSpeechInput(input: HookInput) {
  const m = useStableCallback(useMessages());
  const navigate = useNavigate();
  const [rawAudioChoice, setRawAudioChoice] = useRawAudioChoice();
  const destination = useVoiceTranscriptionDestination();
  const prepared = destination.prepared;
  const onDevice = destination.onDevice === true;
  const grantId = destination.grantId;
  const cloudProvider = destination.cloudProvider;
  const cloudModel = destination.cloudModel;
  const draftSupportsCleanup = useAtomValue(
    environmentPresentations.presentationAtom(input.environmentId),
    (presentation) => {
      const capabilities = presentation?.serverConfig?.environment.capabilities;
      return Boolean(capabilities?.voiceTranscription || capabilities?.cloudVoiceTranscription);
    },
  );
  const originatingConnection = Option.getOrNull(usePreparedConnection(input.environmentId));
  const canCleanUp = useEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope);
  const cleanupPrepared = canCleanUp && draftSupportsCleanup ? originatingConnection : null;
  const [status, setStatus] = useState<{
    readonly prepared: PreparedConnection;
    readonly value: EnvironmentSpeechStatus | null;
  } | null>(null);
  const [setup, setSetup] = useState(INITIAL_SETUP);
  // The draft whose press is still finding out whether to record or download a model first.
  const [startingOwner, setStartingOwner] = useState<string | null>(null);
  const [previousDestination, setPreviousDestination] = useState({ prepared, grantId });
  const [previousOwner, setPreviousOwner] = useState({
    key: input.ownerKey,
    disabled: input.disabled,
  });
  if (previousDestination.prepared !== prepared || previousDestination.grantId !== grantId) {
    setPreviousDestination({ prepared, grantId });
    setSetup(INITIAL_SETUP);
    // A first press's own grant only adds a connection; losing one abandons the press.
    if (previousDestination.prepared) setStartingOwner(null);
  }
  if (previousOwner.key !== input.ownerKey || previousOwner.disabled !== input.disabled) {
    setPreviousOwner({ key: input.ownerKey, disabled: input.disabled });
    setSetup(INITIAL_SETUP);
    setStartingOwner(null);
  }

  const { session, destinationSession } = useRetainedVoiceInputSession({
    prepared,
    grantId,
    onDevice,
    cloudProvider,
    cloudModel,
  });
  const snapshot = useVoiceInputSessionSnapshot(session);
  const owns = snapshot.target?.ownerKey === input.ownerKey;
  const preview = useVoiceInputSessionActivity(
    input.readsActivity === false ? null : session,
    input.ownerKey,
    selectPreview,
  );
  const level = useVoiceInputSessionActivity(
    input.readsLevel ? session : null,
    input.ownerKey,
    selectLevel,
  );
  const state = owns ? snapshot.state : IDLE_VOICE_STATE;
  const retryingDictation = retriesKeptDictation(
    { state: snapshot.state, ownerKey: snapshot.target?.ownerKey ?? null },
    input.ownerKey,
  );
  const rawAudio = voiceInputBlocksSubmission(state)
    ? Boolean(snapshot.target?.attachRecording)
    : !retryingDictation && rawAudioChoice === true && input.acceptsAudio === true;
  // One microphone: another draft's recording leaves this editor without voice input until it ends.
  const busyElsewhere = !owns && voiceInputBlocksSubmission(snapshot.state);

  const startRequestRef = useRef(0);
  const grantedPressRef = useRef<{
    readonly owner: string;
    readonly settle: () => void;
    grantId?: string | null;
    prepared?: PreparedConnection | null;
  } | null>(null);
  const checkingRequestRef = useRef<number | null>(null);
  // Ends a granted press that will not start, so whoever awaits `start()` stops waiting.
  const dropGrantedPress = (owner?: string) => {
    const press = grantedPressRef.current;
    if (!press || (owner !== undefined && press.owner !== owner)) return;
    grantedPressRef.current = null;
    setStartingOwner(null);
    press.settle();
  };
  // Ends a press that is still starting. Bumping `startRequestRef` instead would also end a model
  // setup that press already led to.
  const dropStartingPress = () => {
    checkingRequestRef.current = null;
    dropGrantedPress();
    setStartingOwner(null);
  };
  const latestSetupRef = useRef(setup);
  const latest = {
    input,
    cleanupPrepared,
    session,
    destinationSession,
    rawAudio,
  };
  const latestRef = useRef(latest);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed props before an async completion can read them through the session
  useLayoutEffect(() => {
    // Let a download or an already open setup dialog finish loading in the background.
    if (rawAudio && !latestRef.current.rawAudio && !setup.downloading && !setup.open) {
      startRequestRef.current += 1;
      setSetup(INITIAL_SETUP);
      setStartingOwner(null);
    }
    // Another editor has the microphone, so a press still waiting here will not start.
    // oxlint-disable-next-line react/set-state-in-effect -- also settles the press held in refs, which render cannot do
    if (busyElsewhere && startingOwner !== null) dropStartingPress();
    latestRef.current = latest;
    latestSetupRef.current = setup;
  });
  const mountedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate setup requests when their transcription destination changes or the editor unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startRequestRef.current += 1;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new destination runs the cleanup, which drops setup requests for the old one
  }, [destinationSession]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release a recording that cannot outlive its editor, even when it belongs to a previous destination
  useEffect(() => () => session?.ownerChanged(latestRef.current.input.ownerKey), [session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the global indicator this draft is on screen
  useEffect(
    () => (input.presented === false ? undefined : presentVoiceOwner(input.ownerKey)),
    [input.ownerKey, input.presented],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes the chosen environment's speech status once its connection is available
  useEffect(() => {
    if (rawAudio || !prepared || cloudProvider) return;
    let disposed = false;
    void probeSpeechStatus(prepared)
      .then((value) => {
        if (!disposed) setStatus({ prepared, value });
      })
      .catch(() => {
        if (!disposed) setStatus({ prepared, value: null });
      });
    return () => {
      disposed = true;
    };
  }, [prepared, cloudProvider, rawAudio]);
  const currentStatus = !cloudProvider && status?.prepared === prepared ? status.value : null;
  const setupModelId = setup.model?.id;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls download progress while setup owns an active model download
  useEffect(() => {
    if (!(setup.open || setup.inline) || !setup.downloading || !prepared || !setupModelId) return;
    let disposed = false;
    let refreshing = false;
    const timer = window.setInterval(() => {
      if (refreshing) return;
      refreshing = true;
      void runEnvironmentSpeech(getEnvironmentSpeechModels(prepared))
        .then((result) => {
          if (disposed) return;
          const model = result.models.find((candidate) => candidate.id === setupModelId) ?? null;
          if (model)
            setSetup((current) => ({
              ...current,
              model: { ...model, recommended: current.model?.recommended ?? false },
            }));
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false;
        });
    }, 1_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [prepared, setup.downloading, setup.inline, setup.open, setupModelId]);

  const previousOwnerRef = useRef(input.ownerKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons a recording that cannot outlive its editor when the draft's owner changes
  useEffect(() => {
    const previous = previousOwnerRef.current;
    if (previous === input.ownerKey && !input.disabled) return;
    previousOwnerRef.current = input.ownerKey;
    startRequestRef.current += 1;
    if (previous !== input.ownerKey) session?.ownerChanged(previous);
    else if (session?.ownerKey === input.ownerKey) session.cancel();
  }, [input.ownerKey, input.disabled, session]);

  const submitAfterDictation = useStableCallback((submit: (text: string) => void) => {
    if (latestRef.current.input.disabled || state.phase === "preparing") return;
    if (!session || !voiceInputBlocksSubmission(state)) {
      submit(latestRef.current.input.readDraft().text);
      return;
    }
    session.queueSubmission(latestRef.current.input.ownerKey, submit);
  });

  const createTarget = useStableCallback((): VoiceInputTarget => {
    const owner = latestRef.current.input.ownerKey;
    const readContext = () => {
      const current = latestRef.current;
      return {
        environmentId: current.input.environmentId,
        projectName: current.input.projectName ?? null,
        projectWords: resolveProjectSettings(
          readEnvironmentSettings(current.input.environmentId),
          current.input.projectId ?? null,
        ).settings.speechProjectCustomWords,
        clientSettings: getClientSettings(),
        cleanup: current.input.cleanup !== false,
        cleanupPrepared: current.cleanupPrepared,
        partialText: current.input.readsActivity !== false,
      };
    };
    // Once this editor shows another draft, its environment and cleanup must not see this one.
    const startContext = readContext();
    const persistent = latestRef.current.input.persistentDraft ?? null;
    // Belongs to the editor, not its selection, so it holds after the caret moves or the draft goes off screen.
    const appendBoundary = latestRef.current.input.appendBoundary;
    // While this editor shows the owner, the live editor is the draft; otherwise the stored one.
    const live = () => mountedRef.current && latestRef.current.input.ownerKey === owner;
    return {
      ownerKey: owner,
      attachRecording: rawAudio
        ? async (wav, addition) => {
            const current = latestRef.current.input;
            if (live()) {
              if (!current.disabled && current.attachAudio)
                return current.attachAudio(wav, addition);
            } else if (persistent?.attachStoredAudio && persistent.readStoredText() !== null) {
              return persistent.attachStoredAudio(wav, addition);
            }
            throw new VoiceTranscriptionError({
              code: "unavailable",
              ...translatableMessage(msg("This draft is no longer available.")),
            });
          }
        : null,
      label: latestRef.current.input.label ?? null,
      persistent: persistent !== null,
      open: persistent?.open ?? null,
      waitForSubmission: latestRef.current.input.waitForSubmission,
      waitForDraft: (signal) =>
        live() ? latestRef.current.input.waitForDraft?.(signal) : undefined,
      readDraft: () => {
        if (live()) return { ...latestRef.current.input.readDraft(), appendBoundary };
        const text = persistent?.readStoredText();
        return text == null
          ? null
          : { text, selection: { start: text.length, end: text.length }, appendBoundary };
      },
      commitDraft: (text, selection) => {
        if (!live()) {
          persistent?.commitStoredText(text);
          return;
        }
        if (latestRef.current.input.disabled) return;
        latestRef.current.input.commitDraft(text, selection);
      },
      readContext: () => (live() ? readContext() : startContext),
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a remounted editor takes over its draft's running recording so a queued Send still sees the transcript
  useEffect(() => {
    if (session?.ownerKey === input.ownerKey && voiceInputBlocksSubmission(session.state))
      session.adopt(createTarget());
  }, [session, input.ownerKey, createTarget]);
  // `modelId` is passed when setup has only just chosen the model and state has not caught up.
  const downloadSetupModel = useStableCallback(async (chosenModelId?: string) => {
    const modelId = chosenModelId ?? setupModelId;
    if (!prepared || !modelId || setup.downloading) return;
    const request = ++startRequestRef.current;
    setSetup((current) => ({ ...current, downloading: true, error: null }));
    try {
      const downloaded = await runEnvironmentSpeech(
        downloadEnvironmentSpeechModel(prepared, modelId),
      );
      if (request !== startRequestRef.current) return;
      const outcome = getSpeechModelDownloadOutcome(downloaded, modelId);
      if (outcome === "needs-selection") {
        try {
          await runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, modelId));
        } catch {
          if (request !== startRequestRef.current) return;
          setSetup((current) => ({
            ...current,
            open: true,
            inline: false,
            downloading: false,
            error: m(
              msg("The model downloaded, but this environment could not select it. Try again."),
            ),
          }));
          return;
        }
      }
      if (request !== startRequestRef.current) return;
      const next = await probeSpeechStatus(prepared, true);
      if (request !== startRequestRef.current) return;
      setStatus({ prepared, value: next });
      const ready =
        outcome !== "incomplete" &&
        next.supported &&
        next.modelId === modelId &&
        next.state !== "missing-model";
      if (ready && latestSetupRef.current.inline) {
        setSetup(INITIAL_SETUP);
        toastManager.add({
          type: "success",
          title: m(msg("Voice input is ready")),
          description: m(msg("Press the microphone to start dictating.")),
        });
        return;
      }
      // A failed inline download opens the dialog, which explains it and offers the retry.
      setSetup((current) => ({
        ...current,
        open: true,
        inline: false,
        downloading: false,
        step: ready ? 1 : current.step,
        error: ready ? null : m(msg("The model is not ready. Try downloading it again.")),
      }));
    } catch (error) {
      if (request !== startRequestRef.current) return;
      setSetup((current) => ({
        ...current,
        open: true,
        inline: false,
        downloading: false,
        error:
          speechModelDownloadErrorDetail(error) ??
          m(
            msg("Could not download the model. Check this environment's connection and try again."),
          ),
      }));
    }
  });

  const cancelSetupDownload = useStableCallback(async () => {
    if (!prepared || !setupModelId) return;
    startRequestRef.current += 1;
    setSetup((current) => ({ ...current, open: false, inline: false, downloading: false }));
    try {
      await runEnvironmentSpeech(cancelEnvironmentSpeechModelDownload(prepared, setupModelId));
    } catch (error) {
      setSetup((current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  });

  const loadSetupCatalog = useStableCallback(
    async (
      connection: PreparedConnection,
      selectedModelId: string,
      benchmarkTier: SpeechBenchmarkTier,
      request: number,
    ) => {
      // On this machine the recommended model downloads straight away, beside the mic.
      const inline =
        destination.clientHost === true && latestRef.current.input.inlineSetup === true;
      setSetup({ ...INITIAL_SETUP, open: !inline, inline });
      const catalog = await runEnvironmentSpeech(
        getEnvironmentSpeechModels(connection, true),
      ).catch(() => null);
      if (request !== startRequestRef.current) return;
      const choice = chooseSetupSpeechModel(catalog?.models ?? [], {
        selectedModelId,
        intent: getClientSettings().speechLanguage,
        preferred: preferredSpeechLanguages(),
        benchmarkTier,
      });
      setSetup((current) => ({
        ...current,
        // Without a model to download there is a choice to make, which needs the dialog.
        open: current.open || !choice,
        inline: current.inline && Boolean(choice),
        model: choice ? { ...choice.model, recommended: choice.recommended } : null,
        language: choice?.language ?? null,
        catalogFailed: catalog === null,
        error: choice
          ? null
          : catalog
            ? m(
                msg(
                  "No model matches your language. Choose a model or change the language in Voice settings.",
                ),
              )
            : m(msg("Could not load transcription models. Check the connection and try again.")),
      }));
      if (inline && choice) await downloadSetupModel(choice.model.id);
    },
  );

  const start = useStableCallback(async () => {
    if (session && voiceInputBlocksSubmission(session.state)) return;
    if (!rawAudio && destination.disconnectedLabel !== undefined) {
      // Never another machine: that would send audio somewhere the person did not choose.
      // Shown even while disabled: a thread on that same machine disables its composer.
      const notice = toastManager.add({
        id: "voice-destination-disconnected",
        type: "error",
        title: m(msg`${{ environment: destination.disconnectedLabel }} is not connected.`),
        description: m(
          msg("Reconnect it, or choose another place to transcribe in Voice settings."),
        ),
        actionProps: {
          children: m(msg("Voice settings")),
          onClick: () => {
            toastManager.close(notice);
            void navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
          },
        },
      });
      return;
    }
    if (latestRef.current.input.disabled) return;
    if (session !== destinationSession && session?.state.phase === "error") session.cancel();
    if (rawAudio) {
      if (destinationSession) await destinationSession.start(createTarget());
      return;
    }
    if (setup.downloading) {
      // An inline download already reports beside the mic.
      if (!setup.inline) setSetup((current) => ({ ...current, open: true }));
      return;
    }
    if (!grantId) {
      if (destination.localDefaultEnvironmentId) {
        // This press is the consent: the audio stays on this machine. Recording starts once the
        // grant's session exists, and the returned promise waits for it so a held shortcut's
        // release still lands after preparation.
        const environmentId = destination.localDefaultEnvironmentId;
        dropGrantedPress();
        setStartingOwner(latestRef.current.input.ownerKey);
        await new Promise<void>((settle) => {
          const press = { owner: latestRef.current.input.ownerKey, settle };
          grantedPressRef.current = press;
          window.setTimeout(() => {
            if (grantedPressRef.current === press) dropGrantedPress();
          }, GRANT_RESUME_WINDOW_MS);
          chooseAudioDestination({ kind: "environment", environmentId });
        });
        return;
      }
      if (destination.offerFirstRunSetup && latestRef.current.input.offerSetup !== false)
        await navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
      return;
    }
    if (!destinationSession) return;
    if (rawAudioChoice === null && input.acceptsAudio) {
      setRawAudioChoice(false);
      toastManager.add({
        type: "info",
        title: m(msg("This model accepts audio. You can turn on raw audio in Voice settings.")),
        timeout: 8000,
        actionProps: {
          children: m(msg("Voice settings")),
          onClick: () => void navigate({ to: "/settings/voice", hash: "voice-raw-audio" }),
        },
      });
    }
    const request = ++startRequestRef.current;
    const owner = latestRef.current.input.ownerKey;
    if (onDevice || cloudProvider) {
      await destinationSession.start(createTarget());
      return;
    }
    if (!prepared) return;
    setSetup(INITIAL_SETUP);
    const stillCurrent = () =>
      request === startRequestRef.current &&
      latestRef.current.destinationSession === destinationSession &&
      latestRef.current.input.ownerKey === owner &&
      !latestRef.current.input.disabled;
    const handleStatus = async (latestStatus: EnvironmentSpeechStatus) => {
      if (!stillCurrent()) return;
      setStatus({ prepared, value: latestStatus });
      if (!latestStatus.supported) {
        destinationSession.cancel();
        toastManager.add({
          type: "error",
          title: m(msg("Voice input is not available")),
          description: latestStatus.reason,
        });
      } else if (latestStatus.state === "missing-model") {
        destinationSession.cancel();
        await loadSetupCatalog(prepared, latestStatus.modelId, latestStatus.benchmarkTier, request);
      }
    };

    const statusKnown = status?.prepared === prepared;
    if (!statusKnown || (currentStatus?.supported && currentStatus.state === "missing-model")) {
      // Setup must remain usable without opening the microphone.
      setStartingOwner(owner);
      checkingRequestRef.current = request;
      const pressedAt = performance.now();
      const target = destinationSession.getSnapshot().target;
      const probeCurrent = () =>
        stillCurrent() &&
        checkingRequestRef.current === request &&
        destinationSession.getSnapshot().target === target;
      const latestStatus = await probeSpeechStatus(prepared, statusKnown).catch(
        (error: unknown) => {
          if (probeCurrent()) {
            toastManager.add({
              type: "error",
              title: m(msg("Could not start voice input")),
              description: error instanceof Error ? error.message : String(error),
            });
          }
          return null;
        },
      );
      // A newer press shows its own progress.
      if (request === startRequestRef.current) setStartingOwner(null);
      if (!probeCurrent() || !latestStatus) return;
      await handleStatus(latestStatus);
      if (!latestStatus.supported || latestStatus.state === "missing-model" || !probeCurrent())
        return;
      // A slow first check may still lead to setup, but never to a late recording.
      if (!statusKnown && performance.now() - pressedAt > GRANT_RESUME_WINDOW_MS) return;
    }

    await destinationSession.start(
      createTarget(),
      (latestStatus) => void handleStatus(latestStatus),
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- continues the mic press that granted this machine as the destination once that grant's session and connection exist
  useEffect(() => {
    const press = grantedPressRef.current;
    if (!press) return;
    // The press waits for the grant it added, then for that grant's connection. Losing either
    // ends it.
    press.grantId ??= grantId;
    press.prepared ??= prepared;
    const canResume =
      press.owner === input.ownerKey &&
      press.grantId === grantId &&
      press.prepared === prepared &&
      !input.disabled &&
      !rawAudio;
    // The status probe decides between recording and the model download, so the press waits for it.
    if (
      canResume &&
      (!grantId || !destinationSession || !prepared || status?.prepared !== prepared)
    )
      return;
    setStartingOwner(null);
    grantedPressRef.current = null;
    if (canResume) void start().finally(press.settle);
    else press.settle();
  }, [
    grantId,
    destinationSession,
    prepared,
    status,
    input.ownerKey,
    input.disabled,
    rawAudio,
    start,
  ]);

  const destinationReady =
    grantId === null
      ? Boolean(destination.localDefaultEnvironmentId) ||
        (Boolean(destination.offerFirstRunSetup) && input.offerSetup !== false)
      : onDevice ||
        destination.disconnectedLabel !== undefined ||
        (prepared !== null &&
          (cloudProvider !== undefined ||
            // This machine offers its mic before a grant, so the first probe must not withdraw it.
            (status?.prepared === prepared
              ? status.value?.supported !== false
              : destination.clientHost === true)));
  const { inline: inlineSetup, ...setupState } = setup;
  const starting =
    state.phase === "idle" &&
    !busyElsewhere &&
    (startingOwner === input.ownerKey || (inlineSetup && !setup.downloading));
  return {
    available:
      (rawAudio || destinationReady || starting) &&
      !busyElsewhere &&
      typeof navigator !== "undefined" &&
      Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof AudioWorkletNode !== "undefined",
    status: currentStatus,
    transcriptionEnvironmentId: destination.environmentId,
    transcriptionEnvironmentLabel: destination.label,
    /** A press only explains that the chosen machine is not connected; it never records. */
    ...(!rawAudio && destination.disconnectedLabel !== undefined
      ? { destinationDisconnected: true }
      : {}),
    setup: {
      ...setupState,
      open: setup.open && !rawAudio,
      setOpen: (open: boolean) => setSetup((current) => ({ ...current, open })),
      retryCatalog:
        setup.open && setup.catalogFailed && prepared && currentStatus?.supported
          ? () =>
              loadSetupCatalog(
                prepared,
                currentStatus.modelId,
                currentStatus.benchmarkTier,
                ++startRequestRef.current,
              )
          : null,
      download: downloadSetupModel,
      cancelDownload: cancelSetupDownload,
      startRecording: async () => {
        setSetup((current) => ({ ...current, open: false }));
        await start();
      },
    },
    // Progress of a model download that runs beside the mic rather than in the dialog.
    ...(inlineSetup && setup.downloading
      ? {
          download: {
            downloaded: setup.model?.downloaded ?? 0,
            total: setup.model?.size ?? 0,
          },
        }
      : {}),
    // Display only: blocksSubmission and freezesEditor still follow the session, so Send works.
    state: starting ? STARTING_VOICE_STATE : state,
    /** A press is still choosing between a recording and a model download. */
    starting,
    preview: state.phase === "recording" || state.phase === "transcribing" ? preview : null,
    level,
    recordingStartedAt: owns ? snapshot.recordingStartedAt : null,
    draftHadText: owns && snapshot.draftHadText,
    preparing: state.phase === "preparing",
    busyElsewhere,
    blocksSubmission: voiceInputBlocksSubmission(state),
    freezesEditor:
      voiceInputBlocksSubmission(state) && (!input.allowDraftEdits || snapshot.sendPending),
    start,
    rawAudio,
    prewarm: useStableCallback(() => {
      if (rawAudio || !grantId || !prepared || cloudProvider || onDevice || state.phase !== "idle")
        return;
      // A cached missing-model status can predate a model selection; the environment decides.
      if (currentStatus?.supported === false) return;
      prewarmEnvironmentSpeech(prepared, runEnvironmentSpeech, bindAudioGrant(grantId));
    }),
    submitAfterDictation,
    stop: useStableCallback(() => (owns && session ? session.stop() : Promise.resolve())),
    /** Controls this draft's recording later, even once the editor shows another draft. */
    bindRecording: useStableCallback(() => {
      const owner = latestRef.current.input.ownerKey;
      // Read late: a first press that grants this machine gets its session a moment after binding.
      const bound = () => {
        dropGrantedPress(owner);
        const current = latestRef.current.session;
        const target = current?.getSnapshot().target;
        return target?.ownerKey === owner && Boolean(target.attachRecording) === rawAudio
          ? current
          : null;
      };
      return {
        stop: () => bound()?.stop() ?? Promise.resolve(),
        cancel: () => bound()?.cancel(),
      };
    }),
    dropStartingPress: useStableCallback(dropStartingPress),
    cancel: useStableCallback(() => {
      dropStartingPress();
      if (!rawAudio) {
        startRequestRef.current += 1;
        setSetup(INITIAL_SETUP);
      }
      if (owns) session?.cancel();
    }),
    skipPostProcessing: useStableCallback(() => {
      if (owns) session?.skipPostProcessing();
    }),
  };
}
