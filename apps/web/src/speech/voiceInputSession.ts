import {
  postProcessEnvironmentTranscript,
  VoiceInputController,
  resolveVoiceInputState,
  voiceInputBlocksSubmission,
  type TranscriptAnchor,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputFailure,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentInternalError } from "@t3tools/contracts/environmentHttp";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  EnvironmentSpeechStatus,
  SpeechCustomWords,
  SpeechPostProcessingOptions,
  SpeechStreamText,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { encodeSpeechWav, resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { useEffect, useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import {
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
} from "./browserVoiceInput";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  bindAudioGrant,
  readCleanupGrant,
  readRawAudioChoice,
  useRawAudioChoice,
} from "./voiceConsent";
import { getMessages, msg, useMessages } from "gt-react";
import { translatableError } from "@t3tools/client-runtime/errors";

const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);

export const IDLE_VOICE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
  readonly appendBoundary?: VoiceDraftSnapshot["appendBoundary"];
};

/** What a recording needs from its editor, read once when it starts. */
export type VoiceRecordingContext = {
  readonly environmentId: EnvironmentId;
  readonly projectName: string | null;
  readonly projectWords: SpeechCustomWords;
  readonly clientSettings: ClientSettings;
  readonly cleanup: boolean;
  readonly cleanupPrepared: PreparedConnection | null;
  /** False when the editor shows no live transcript, so the stream skips partial text. */
  readonly partialText: boolean;
};

export type VoiceInputTarget = {
  readonly attachRecording?:
    | ((wav: Uint8Array<ArrayBuffer>, addition: AttachmentAddition) => Promise<void>)
    | null;
  readonly ownerKey: string;
  /** Names the draft in the indicator shown while its editor is off screen. */
  readonly label: string | null;
  /** A target that can outlive its editor (a thread draft) keeps recording when the owner changes. */
  readonly persistent: boolean;
  readonly open: (() => void) | null;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  readonly waitForSubmission?: VoiceInputControllerDependencies["waitForDraft"];
  readonly readDraft: () => DraftInput | null;
  readonly commitDraft: (text: string, selection: DraftInput["selection"]) => void;
  readonly readContext: () => VoiceRecordingContext;
};

export type VoiceInputSessionSnapshot = {
  readonly state: VoiceInputState;
  readonly target: VoiceInputTarget | null;
  /** Wall-clock start of the current recording, so every view shows the same elapsed time. */
  readonly recordingStartedAt: number | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly sendPending: boolean;
};

export type VoiceInputSessionActivity = {
  readonly level: number;
  /** Counts levels received, so a meter redraws its scrolling history even when the level repeats. */
  readonly levels: number;
  readonly preview: SpeechStreamText | null;
};

type SessionKey = {
  /** Apple Speech and attachment-only sessions don't need an environment. */
  readonly prepared: PreparedConnection | null;
  readonly grantId: string | null;
  readonly cloudProvider: CloudSpeechProvider | undefined;
  readonly cloudModel: CloudSpeechModelId | undefined;
};

const SILENT_ACTIVITY: VoiceInputSessionActivity = { level: 0, levels: 0, preview: null };
/** More levels than any meter draws at once, newest last. */
const VOICE_LEVEL_HISTORY = 512;
export const SILENT_LEVEL_HISTORY: Float32Array = new Float32Array(VOICE_LEVEL_HISTORY);

function sameStreamText(a: SpeechStreamText | null, b: SpeechStreamText | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.committed === b.committed && a.tentative === b.tentative;
}

const previewSubscribers = new Map<string, Set<() => void>>();

function notifyPreviewSubscribers(ownerKey: string | null): void {
  if (ownerKey === null) return;
  const listeners = previewSubscribers.get(ownerKey);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function cleanupContext({ text, selection }: DraftInput): DraftInput {
  const limit = 1_024;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const before = text.slice(Math.max(0, start - limit), start);
  const selected = text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
}

/**
 * The browser has one microphone, so every editor shares one dictation per destination. The
 * recording belongs to the target that started it, not to whichever editor is mounted now.
 */
export class VoiceInputSession {
  readonly key: SessionKey;
  private readonly controller: VoiceInputController;
  private target: VoiceInputTarget | null = null;
  private pendingSubmission: {
    readonly ownerKey: string;
    readonly submit: (text: string) => void;
    text?: string;
  } | null = null;
  private snapshot: VoiceInputSessionSnapshot = {
    state: IDLE_VOICE_STATE,
    target: null,
    recordingStartedAt: null,
    draftHadText: false,
    sendPending: false,
  };
  private activity = SILENT_ACTIVITY;
  private preview: SpeechStreamText | null = null;
  private previewLocale: string | null = null;
  // Kept here, not in a meter, so a meter that remounts (a thread switch) draws the same recording.
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY);
  private readonly listeners = new Set<() => void>();
  private readonly activityListeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private disposed = false;
  private onSpeechStatus: ((status: EnvironmentSpeechStatus) => void) | undefined;

  constructor(key: SessionKey) {
    this.key = key;
    const hasAudioConsent = key.grantId ? bindAudioGrant(key.grantId) : () => false;
    let recordingPreferences:
      | {
          readonly cleanup: SpeechPostProcessingOptions | null;
          readonly cleanupGrant: string | null;
          readonly cleanupPrepared: PreparedConnection | null;
        }
      | undefined;
    const platformInput = {
      hasAudioConsent,
      getStatusListener: () => this.onSpeechStatus,
      getStreamingEnabled: () =>
        this.target?.readContext().clientSettings.speechStreaming ??
        DEFAULT_CLIENT_SETTINGS.speechStreaming,
      getPartialText: () => this.target?.readContext().partialText ?? true,
      getTranscriptionOptions: (): SpeechTranscriptionOptions => {
        const context = this.target?.readContext();
        if (!context) throw translatableError(msg("Voice input has no draft to record into."));
        const settings = context.clientSettings;
        const cleanupGrant = context.cleanup ? readCleanupGrant() : null;
        const cleanupEnabled = cleanupGrant !== null;
        const cue = cleanupEnabled && context.cleanupPrepared ? settings.speechCorrectionWord : "";
        const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
          personal: settings.speechCustomWords,
          project: context.projectWords,
          hints: [cue, context.projectName ?? ""],
        });
        recordingPreferences = {
          cleanupGrant,
          cleanupPrepared: context.cleanupPrepared,
          cleanup: cleanupEnabled
            ? {
                speechCustomWords,
                speechPostProcessingPrompt: settings.speechPostProcessingPrompt,
                ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
              }
            : null,
        };
        return {
          speechLanguage: settings.speechLanguage,
          speechTranslateToEnglish: settings.speechTranslateToEnglish,
          speechCustomWords,
          ...(speechHints.length > 0 ? { speechHints } : {}),
          speechRemoveFillerWords: settings.speechRemoveFillerWords,
          ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
          speechSilenceFiltering: settings.speechSilenceFiltering,
        };
      },
      getMicrophoneId: chooseRecordingMicrophone,
      onLevel: (level: number) => {
        this.levelHistory.copyWithin(0, 1);
        this.levelHistory[VOICE_LEVEL_HISTORY - 1] = level;
        for (const listener of this.levelListeners) listener();
        if (this.activityListeners.size > 0) {
          this.publishActivity({ ...this.activity, level, levels: this.activity.levels + 1 });
        }
      },
      onError: (failure: VoiceInputFailure) => {
        if (!this.disposed) void this.controller.interruptRecording(failure);
      },
    };
    const platform = key.prepared
      ? createBrowserVoiceInputPlatform({
          ...platformInput,
          prepared: key.prepared,
          cloudProvider: key.cloudProvider,
          cloudModel: key.cloudModel,
          onText: (preview) => {
            if (!this.disposed) this.publishPreview(preview);
          },
          onLocale: (locale) => {
            if (!this.disposed) this.previewLocale = locale;
          },
        })
      : createAppleSpeechVoiceInputPlatform(platformInput);
    const postProcess: NonNullable<VoiceInputControllerDependencies["postProcess"]> = (
      transcript,
      options,
    ) => {
      const preferences = recordingPreferences;
      if (
        !preferences?.cleanup ||
        !hasAudioConsent() ||
        preferences.cleanupGrant !== readCleanupGrant() ||
        this.target?.ownerKey !== options.draft.ownerKey
      )
        return null;
      if (!preferences.cleanupPrepared)
        return Promise.reject(
          translatableError(msg("The draft's environment is unavailable for transcript cleanup.")),
        );
      return runEnvironmentSpeech(
        postProcessEnvironmentTranscript(
          preferences.cleanupPrepared,
          transcript,
          cleanupContext(options.draft),
          preferences.cleanup,
          () => hasAudioConsent() && preferences.cleanupGrant === readCleanupGrant(),
        ),
        options,
      ).then((result) => result.text);
    };
    this.controller = new VoiceInputController({
      retryFailedRecording: true,
      recorder: platform.recorder,
      canStart: () => !this.target?.attachRecording || readRawAudioChoice() === true,
      getRecordingHandler: () => {
        if (!this.target?.attachRecording) return null;
        return async (uri, options) => {
          // The recording has ended: what joins the draft while it is read goes behind it.
          const addition = beginAttachmentAddition();
          try {
            const response = await fetch(uri, { signal: options.signal });
            const samples = new Float32Array(await response.arrayBuffer());
            options.signal.throwIfAborted();
            // An editor that remounted during the read has replaced the target.
            const attach = this.target?.attachRecording;
            if (!attach) throw translatableError(msg("This draft is no longer available."));
            await attach(encodeSpeechWav(samples), addition);
          } finally {
            endAttachmentAddition(addition);
          }
          const target = this.target;
          if (!target) return;
          const waiting = this.pendingSubmission && target.waitForSubmission?.(options.signal);
          if (waiting) await waiting;
          if (!options.signal.aborted && this.pendingSubmission?.ownerKey === target.ownerKey) {
            const draft = target.readDraft();
            if (draft) this.pendingSubmission.text = draft.text;
          }
        };
      },
      getTranscriber: () => (key.grantId ? platform.transcriber : null),
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => undefined,
      releaseRecording: async () => platform.cancelRecording(),
      deleteRecording: platform.deleteRecording,
      postProcess,
      onPostProcessingError: async (error) => {
        const m = await getMessages();
        const added = m(msg("The original transcript was added."));
        const detail = isEnvironmentInternalError(error) ? error.detail : undefined;
        toastManager.add({
          type: "warning",
          title: m(msg("Transcript cleanup failed")),
          description: detail ? `${detail} ${added}` : added,
        });
      },
      waitForDraft: (signal) => {
        const target = this.target;
        const waiting = this.pendingSubmission && target?.waitForSubmission?.(signal);
        if (!waiting) return target?.waitForDraft?.(signal);
        return waiting.then(() =>
          signal.aborted ? undefined : this.target?.waitForDraft?.(signal),
        );
      },
      readDraft: (): VoiceDraftSnapshot | null => {
        const target = this.target;
        const draft = target?.readDraft();
        return target && draft ? { ownerKey: target.ownerKey, ...draft } : null;
      },
      commitDraft: (text, selection) => {
        const ownerKey = this.target?.ownerKey ?? null;
        this.target?.commitDraft(text, selection);
        if (ownerKey !== null && this.pendingSubmission?.ownerKey === ownerKey) {
          this.pendingSubmission.text = text;
        }
      },
      onStateChange: (state) => {
        if (this.disposed) return;
        const recordingStartedAt =
          state.phase !== "recording" ? null : (this.snapshot.recordingStartedAt ?? Date.now());
        this.publish({
          ...this.snapshot,
          state,
          recordingStartedAt,
          sendPending: voiceInputBlocksSubmission(state) && this.pendingSubmission !== null,
        });
        if (this.target?.attachRecording) {
          for (const listener of registryListeners) listener();
        }
        if (!voiceInputBlocksSubmission(state)) {
          this.previewLocale = null;
          this.publishPreview(null);
        }
        if (state.phase !== "recording" && state.phase !== "transcribing") {
          this.publishActivity(SILENT_ACTIVITY);
        }
        if (state.phase === "error") {
          this.pendingSubmission = null;
          return;
        }
        if (state.phase === "idle" && this.pendingSubmission !== null) {
          const pending = this.pendingSubmission;
          this.pendingSubmission = null;
          if (pending.text !== undefined) pending.submit(pending.text);
        }
      },
    });
  }

  get state(): VoiceInputState {
    return this.controller.currentState;
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSessionSnapshot => this.snapshot;

  readonly subscribeActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  };

  /** Notifies as each level joins the history, so a meter can draw it without a React render. */
  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getActivity = (): VoiceInputSessionActivity => this.activity;

  readonly getPreview = (): SpeechStreamText | null => this.preview;

  readonly getTranscriptAnchors = (): readonly TranscriptAnchor[] =>
    this.controller.transcriptAnchors;

  readonly setTranscriptAnchors = (anchors: readonly TranscriptAnchor[]): void => {
    this.controller.setTranscriptAnchors(anchors);
  };

  readonly getPreviewLocale = (): string => {
    if (this.previewLocale) return this.previewLocale;
    const settings = this.target?.readContext().clientSettings;
    if (!settings) return DEFAULT_CLIENT_SETTINGS.speechLanguage;
    return settings.speechTranslateToEnglish ? "auto" : settings.speechLanguage;
  };

  /** The recording's levels so far, mutated in place as each one arrives. */
  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  /** Starts recording into `target`, or does nothing while another draft holds the microphone. */
  start(
    target: VoiceInputTarget,
    onSpeechStatus?: (status: EnvironmentSpeechStatus) => void,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const busyElsewhere =
      voiceInputBlocksSubmission(this.controller.currentState) &&
      this.target?.ownerKey !== target.ownerKey;
    if (busyElsewhere) return Promise.resolve();
    const previousOwnerKey = this.target?.ownerKey ?? null;
    this.pendingSubmission = null;
    this.target = target;
    this.onSpeechStatus = onSpeechStatus;
    this.levelHistory.fill(0);
    for (const listener of this.levelListeners) listener();
    const initialDraft = target.readDraft();
    this.previewLocale = null;
    if (previousOwnerKey !== null && previousOwnerKey !== target.ownerKey) {
      notifyPreviewSubscribers(previousOwnerKey);
    }
    this.publishPreview(null);
    this.publishActivity(SILENT_ACTIVITY);
    const draftHadText = (initialDraft?.text.trim().length ?? 0) > 0;
    this.publish({ ...this.snapshot, target, draftHadText });
    return this.controller.start();
  }

  /** A newly mounted editor for the recording's draft replaces the target that started it. */
  adopt(target: VoiceInputTarget): void {
    if (this.disposed || this.target?.ownerKey !== target.ownerKey) return;
    this.target = target;
    this.publish({ ...this.snapshot, target });
  }

  /** Only a successful transcript or recording attachment releases the queued send. */
  queueSubmission(ownerKey: string, submit: (text: string) => void): boolean {
    if (
      this.disposed ||
      this.target?.ownerKey !== ownerKey ||
      !voiceInputBlocksSubmission(this.controller.currentState)
    ) {
      return false;
    }
    this.pendingSubmission = { ownerKey, submit };
    this.publish({ ...this.snapshot, sendPending: true });
    if (this.controller.currentState.phase === "recording") {
      void this.controller.stop();
    }
    return true;
  }

  stop(): Promise<void> {
    return this.controller.stop();
  }

  cancel(): void {
    this.pendingSubmission = null;
    this.controller.cancel();
  }

  skipPostProcessing(): void {
    this.controller.skipPostProcessing();
  }

  /** The editor for `ownerKey` now shows another draft; only a persistent target whose stored draft still exists keeps going. */
  ownerChanged(ownerKey: string): void {
    if (this.target?.ownerKey !== ownerKey) return;
    if (this.target.persistent && this.target.readDraft() !== null) return;
    this.pendingSubmission = null;
    this.controller.ownerChanged();
  }

  dispose(): void {
    const ownerKey = this.target?.ownerKey ?? null;
    this.disposed = true;
    this.pendingSubmission = null;
    this.previewLocale = null;
    this.preview = null;
    this.controller.dispose();
    this.listeners.clear();
    this.activityListeners.clear();
    this.levelListeners.clear();
    notifyPreviewSubscribers(ownerKey);
  }

  private publish(snapshot: VoiceInputSessionSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private publishPreview(preview: SpeechStreamText | null): void {
    if (sameStreamText(this.preview, preview)) return;
    this.preview = preview;
    notifyPreviewSubscribers(this.target?.ownerKey ?? null);
    this.publishActivity({ ...this.activity, preview });
  }

  private publishActivity(activity: VoiceInputSessionActivity): void {
    if (
      activity.level === this.activity.level &&
      activity.levels === this.activity.levels &&
      activity.preview === this.activity.preview
    )
      return;
    this.activity = activity;
    for (const listener of this.activityListeners) listener();
  }
}

const sessions = new Map<VoiceInputSession, number>();
const registryListeners = new Set<() => void>();

export function hasActiveVoiceInput(ownerKey: string): boolean {
  for (const session of sessions.keys()) {
    if (session.ownerKey === ownerKey && voiceInputBlocksSubmission(session.state)) return true;
  }
  return false;
}

/** Subscribe to live streamed text updates for `ownerKey` without waking on microphone levels. */
export function subscribeVoicePreview(ownerKey: string, listener: () => void): () => void {
  let listeners = previewSubscribers.get(ownerKey);
  if (!listeners) {
    listeners = new Set();
    previewSubscribers.set(ownerKey, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && previewSubscribers.get(ownerKey) === listeners) {
      previewSubscribers.delete(ownerKey);
    }
  };
}

export function readVoicePreview(ownerKey: string): {
  readonly recording: boolean;
  readonly preview: SpeechStreamText | null;
  readonly anchors: readonly TranscriptAnchor[];
  readonly setAnchors?: (anchors: readonly TranscriptAnchor[]) => void;
  readonly locale: string;
} {
  for (const session of sessions.keys()) {
    const { phase } = session.state;
    if (
      session.ownerKey === ownerKey &&
      (phase === "recording" || phase === "transcribing" || phase === "post-processing")
    ) {
      return {
        recording: phase === "recording",
        preview: session.getPreview(),
        anchors: session.getTranscriptAnchors(),
        setAnchors: session.setTranscriptAnchors,
        locale: session.getPreviewLocale(),
      };
    }
  }
  return { recording: false, preview: null, anchors: [], locale: "auto" };
}

export function hasActiveVoiceInputMatching(predicate: (ownerKey: string) => boolean): boolean {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      voiceInputBlocksSubmission(session.state) &&
      predicate(session.ownerKey)
    ) {
      return true;
    }
  }
  return false;
}

function sameKey(session: VoiceInputSession, key: SessionKey): boolean {
  return (
    session.key.prepared === key.prepared &&
    session.key.grantId === key.grantId &&
    session.key.cloudProvider === key.cloudProvider &&
    session.key.cloudModel === key.cloudModel
  );
}

function findSession(key: SessionKey): VoiceInputSession | null {
  for (const session of sessions.keys()) if (sameKey(session, key)) return session;
  return null;
}

/** Every holder of a destination shares one session; the last release disposes it. */
function retainVoiceInputSession(key: SessionKey): () => void {
  const session = findSession(key) ?? new VoiceInputSession(key);
  sessions.set(session, (sessions.get(session) ?? 0) + 1);
  for (const listener of registryListeners) listener();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (sessions.get(session) ?? 1) - 1;
    if (count > 0) {
      sessions.set(session, count);
      return;
    }
    sessions.delete(session);
    session.dispose();
    for (const listener of registryListeners) listener();
  };
}

function subscribeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

// A raw recording and its error belong to the draft until it finishes or is dismissed.
function activeRecording() {
  for (const session of sessions.keys()) {
    if (session.getSnapshot().target?.attachRecording && session.state.phase !== "idle")
      return session;
  }
  return null;
}

export function cancelRawRecordingMatching(matches: (ownerKey: string) => boolean): void {
  const recording = activeRecording();
  if (recording?.ownerKey && matches(recording.ownerKey)) recording.cancel();
}

export function useRetainedVoiceInputSession(input: {
  readonly prepared: PreparedConnection | null;
  readonly grantId: string | null;
  readonly onDevice?: boolean | undefined;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
}) {
  const [rawAudio] = useRawAudioChoice();
  const recording = useSyncExternalStore(subscribeRegistry, activeRecording);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain raw capture independently of changes to the transcription destination
  useEffect(() => (recording ? retainVoiceInputSession(recording.key) : undefined), [recording]);
  const { cloudProvider, cloudModel } = input;
  const prepared = input.onDevice ? null : input.prepared;
  const grantId = input.onDevice || prepared ? input.grantId : null;
  const ready = grantId !== null || rawAudio === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains the shared recording session for this destination while mounted
  useEffect(() => {
    if (!ready || typeof navigator === "undefined") return;
    return retainVoiceInputSession({ prepared, grantId, cloudProvider, cloudModel });
  }, [ready, prepared, grantId, cloudProvider, cloudModel]);
  const destinationSession = useSyncExternalStore(subscribeRegistry, () =>
    ready ? findSession({ prepared, grantId, cloudProvider, cloudModel }) : null,
  );
  return { session: recording ?? destinationSession, destinationSession };
}

const IDLE_SNAPSHOT: VoiceInputSessionSnapshot = {
  state: IDLE_VOICE_STATE,
  target: null,
  recordingStartedAt: null,
  draftHadText: false,
  sendPending: false,
};
const noSubscription = () => () => {};

export function useVoiceInputSessionSnapshot(
  session: VoiceInputSession | null,
): VoiceInputSessionSnapshot {
  const m = useMessages();
  const snapshot = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    session ? session.getSnapshot : () => IDLE_SNAPSHOT,
  );
  const state = resolveVoiceInputState(snapshot.state, m);
  return state === snapshot.state ? snapshot : { ...snapshot, state };
}

export function useVoiceInputSessionActivity<T>(
  session: VoiceInputSession | null,
  ownerKey: string | null,
  select: (activity: VoiceInputSessionActivity) => T,
): T {
  // Activity changes many times a second, so only the owning editor reads it, and only the part
  // it shows: a reader of the live text does not re-render for each level.
  const owns = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    () => session !== null && ownerKey !== null && session.ownerKey === ownerKey,
  );
  return useSyncExternalStore(owns && session ? session.subscribeActivity : noSubscription, () =>
    select(owns && session ? session.getActivity() : SILENT_ACTIVITY),
  );
}

// Editors register the owner they show, so the indicator appears only while its draft is off screen.
const presentedOwners = new Map<string, number>();
const presentationListeners = new Set<() => void>();

export function presentVoiceOwner(ownerKey: string): () => void {
  presentedOwners.set(ownerKey, (presentedOwners.get(ownerKey) ?? 0) + 1);
  for (const listener of presentationListeners) listener();
  return () => {
    const count = (presentedOwners.get(ownerKey) ?? 1) - 1;
    if (count > 0) presentedOwners.set(ownerKey, count);
    else presentedOwners.delete(ownerKey);
    for (const listener of presentationListeners) listener();
  };
}

function subscribePresentation(listener: () => void): () => void {
  presentationListeners.add(listener);
  return () => presentationListeners.delete(listener);
}

export function useVoiceOwnerPresented(ownerKey: string | null): boolean {
  return useSyncExternalStore(
    subscribePresentation,
    () => ownerKey !== null && presentedOwners.has(ownerKey),
  );
}

export function backgroundVoiceInput() {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      !presentedOwners.has(session.ownerKey) &&
      voiceInputBlocksSubmission(session.state)
    )
      return session;
  }
  return null;
}

export function hasPresentedActiveVoiceInput(): boolean {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      presentedOwners.has(session.ownerKey) &&
      voiceInputBlocksSubmission(session.state)
    ) {
      return true;
    }
  }
  return false;
}
