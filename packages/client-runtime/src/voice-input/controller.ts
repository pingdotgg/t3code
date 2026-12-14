import { retainVoiceRecording, type VoiceRecording, type VoiceNamingSource } from "./naming.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import * as Schema from "effect/Schema";
import { replaceTextRange } from "@t3tools/shared/composerTrigger";

import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
} from "./transcription.ts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

export const MICROPHONE_PERMISSION_ERROR = msg(
  "Microphone access is required for voice input. Allow access in your browser or system settings and try again.",
);

function isMicrophonePermissionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "NotAllowedError"
  );
}

function isMicrophoneNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "NotFoundError"
  );
}

export type VoiceInputPhase =
  | "idle"
  | "preparing"
  | "recording"
  | "transcribing"
  | "post-processing"
  | "error";

/** Which known failure `error` describes, so clients label it without reading the text. */
export type VoiceInputErrorCode =
  | "microphone-blocked"
  | "microphone-missing"
  | "draft-unavailable"
  | "already-recording"
  | "unavailable"
  | "still-transcribing"
  | "language-unsupported"
  | "start-failed"
  | "interrupted"
  | "finish-failed"
  | "transcription-failed"
  | "draft-changed"
  | "no-speech"
  | "microphone-failed"
  | "microphone-disconnected";

export type VoiceInputState = {
  readonly phase: VoiceInputPhase;
  readonly error: string | null;
  readonly errorAction: "retry" | "settings" | null;
  readonly errorCode?: VoiceInputErrorCode;
};

type VoiceInputFailure = { readonly message: string; readonly code?: VoiceInputErrorCode };

export function voiceInputBlocksSubmission(state: VoiceInputState): boolean {
  return (
    state.phase === "preparing" ||
    state.phase === "recording" ||
    state.phase === "transcribing" ||
    state.phase === "post-processing"
  );
}

export type VoiceDraftSnapshot = {
  readonly ownerKey: string;
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

export type VoiceRecorderStatus = {
  readonly isFinished: boolean;
  readonly hasError: boolean;
  readonly error: string | null;
  readonly url: string | null;
};

export interface VoiceRecorder {
  readonly uri: string | null;
  prepareToRecordAsync(signal?: AbortSignal): Promise<void>;
  record(): void;
  stop(): Promise<void>;
}

export type VoiceRecordingHandler = (
  uri: string,
  options: { readonly signal: AbortSignal },
) => Promise<void | VoiceRecording>;

export type VoiceInputControllerDependencies = {
  readonly recorder: VoiceRecorder;
  /** Capture the grant now, but prepare speech only if a sent recording needs a name. */
  readonly getNamingTranscriber?: () => VoiceNamingSource | null;
  readonly getRecordingHandler?: () => VoiceRecordingHandler | null;
  readonly canStart?: () => boolean;
  readonly getTranscriber: () => VoiceTranscriber | null;
  readonly requestPermission: () => Promise<{
    readonly granted: boolean;
    readonly canAskAgain: boolean;
  }>;
  readonly configureRecording: () => Promise<void>;
  readonly releaseRecording: () => Promise<void>;
  readonly deleteRecording: (uri: string) => void;
  /** Keep a recording whose transcription failed so the next start retries it without recording again. */
  readonly retryFailedRecording?: boolean;
  /**
   * Optional cleanup of the transcript before insertion. Returning null skips it for this
   * recording; a failure falls back to the raw transcript.
   */
  readonly postProcess?:
    | ((
        transcript: string,
        options: { readonly signal: AbortSignal; readonly draft: VoiceDraftSnapshot },
      ) => Promise<string> | null)
    | undefined;
  readonly onPostProcessingError?: (error: unknown) => void;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly commitDraft: (
    text: string,
    selection: { readonly start: number; readonly end: number },
  ) => void;
  readonly onStateChange: (state: VoiceInputState) => void;
  /** Resolves error copy in the UI language; English when omitted. */
  readonly resolve?: M;
};

type TranscriptCommitResult =
  | {
      readonly kind: "commit";
      readonly text: string;
      readonly selection: { readonly start: number; readonly end: number };
    }
  | { readonly kind: "stale" }
  | { readonly kind: "empty" };

const WORD_SPACELESS_LANGUAGES = new Set(["ja", "zh", "cmn", "yue", "th", "lo", "km", "my"]);

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

// Where `position` in `before` lands in `text`, placed after anything inserted at it.
function mapPosition(before: string, text: string, position: number, suffixFirst: boolean) {
  const shared = Math.min(before.length, text.length);
  const matchesFromEnd = (offset: number) =>
    before[before.length - 1 - offset] === text[text.length - 1 - offset];
  let prefix = 0;
  let suffix = 0;
  // Matching is per UTF-16 unit; never let a boundary split a surrogate pair.
  const scanSuffix = (limit: number) => {
    while (suffix < limit && matchesFromEnd(suffix)) suffix += 1;
    if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) suffix -= 1;
  };
  if (suffixFirst) scanSuffix(shared);
  while (prefix < shared - suffix && before[prefix] === text[prefix]) prefix += 1;
  if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) prefix -= 1;
  if (!suffixFirst) scanSuffix(shared - prefix);
  if (position < prefix) return position;
  if (position >= before.length - suffix) return position + text.length - before.length;
  return text.length - suffix;
}

export function resolveTranscriptCommit(
  captured: VoiceDraftSnapshot,
  current: VoiceDraftSnapshot | null,
  transcript: string,
  locale: string,
): TranscriptCommitResult {
  if (!current || current.ownerKey !== captured.ownerKey) {
    return { kind: "stale" };
  }

  const replacement = transcript.trim();
  if (replacement.length === 0) {
    return { kind: "empty" };
  }

  const { text } = current;
  // An edit made while recording (a citation, a paste) is never replaced. The edit's position is
  // ambiguous over repeated text, so insert after the selection under both extreme alignments.
  const unchanged = text === captured.text;
  const end = unchanged
    ? captured.selection.end
    : Math.max(
        mapPosition(captured.text, text, captured.selection.end, false),
        mapPosition(captured.text, text, captured.selection.end, true),
      );
  const start = unchanged ? captured.selection.start : end;
  const isEmptySelection = start === end;
  const language = locale.split(/[-_]/)[0]!.toLowerCase();
  let insertion = replacement;
  if (isEmptySelection && !WORD_SPACELESS_LANGUAGES.has(language)) {
    const auto = language === "auto";
    // Auto has no resolved locale: space known word-separated scripts without changing CJK.
    // Bengali and Devanagari vowel signs also match \p{M}; (?!\p{M}) keeps the base match linear.
    let leftBase = start;
    while (leftBase > 0 && /\p{M}/u.test(text[leftBase - 1]!)) leftBase -= 1;
    const left = text.slice(Math.max(0, leftBase - 2), start);
    const right = text.slice(start, start + 2);
    const leftEdge = auto
      ? /(?:(?!\p{M})[\p{Script=Latin}\p{Script=Bengali}\p{Script=Devanagari}0-9]\p{M}*|[.!?,:;)\]}'"])$/u
      : /(?:\p{L}|\p{M}|\p{N}|[.!?,:;)\]}'"])$/u;
    const rightEdge = auto
      ? /^[\p{Script=Latin}\p{Script=Bengali}\p{Script=Devanagari}0-9([{'"]/u
      : /^[\p{L}\p{M}\p{N}([{'"]/u;
    const leftNeedsBoundary =
      (!auto ||
        /^[\p{Script=Latin}\p{Script=Bengali}\p{Script=Devanagari}\p{N}]/u.test(replacement)) &&
      leftEdge.test(left) &&
      (!right || /^\s/.test(right));
    const rightNeedsBoundary =
      (!auto ||
        /(?!\p{M})[\p{Script=Latin}\p{Script=Bengali}\p{Script=Devanagari}\p{N}]\p{M}*$/u.test(
          replacement,
        )) &&
      rightEdge.test(right) &&
      (!left || /\s$/.test(left));
    insertion = `${leftNeedsBoundary ? " " : ""}${replacement}${rightNeedsBoundary ? " " : ""}`;
  }

  const result = replaceTextRange(text, start, end, insertion);
  return {
    kind: "commit",
    text: result.text,
    selection: { start: result.cursor, end: result.cursor },
  };
}

type VoiceInputSession = {
  abandoned: boolean;
  readonly released: Promise<void>;
  readonly release: () => void;
};

let activeSession: VoiceInputSession | null = null;
let activeTranscriptionOperation: Promise<unknown> | null = null;

function acquireSession(): VoiceInputSession | null {
  if (activeSession) return null;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const token = { abandoned: false, released, release };
  activeSession = token;
  return token;
}

function releaseSession(token: VoiceInputSession | null): void {
  if (token && activeSession === token) {
    activeSession = null;
    token.release();
  }
}

async function runTranscriptionOperation<T>(operation: () => Promise<T>): Promise<T> {
  if (activeTranscriptionOperation) {
    throw new Error("voice-operation-busy");
  }

  const promise = operation();
  activeTranscriptionOperation = promise;
  try {
    return await promise;
  } finally {
    if (activeTranscriptionOperation === promise) activeTranscriptionOperation = null;
  }
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

function preparationFailure(error: unknown, resolve: M): VoiceInputFailure {
  if (error instanceof Error && error.message === "voice-operation-busy") {
    return {
      message: resolve(msg("Voice transcription is still finishing. Try again shortly.")),
      code: "still-transcribing",
    };
  }
  if (errorCode(error) === "unsupported-locale") {
    return {
      message: resolve(msg("Voice transcription is not available for this language.")),
      code: "language-unsupported",
    };
  }
  return isVoiceTranscriptionError(error) && error.message.trim()
    ? { message: errorDisplayMessage(error, resolve) ?? error.message }
    : { message: resolve(msg("Could not prepare voice transcription.")), code: "start-failed" };
}

function transcriptionFailure(error: unknown, resolve: M): VoiceInputFailure {
  if (error instanceof Error && error.message === "voice-operation-busy") {
    return {
      message: resolve(msg("Voice transcription is still finishing. Try again shortly.")),
      code: "still-transcribing",
    };
  }
  if (isVoiceTranscriptionError(error)) {
    const message = errorDisplayMessage(error, resolve) ?? error.message;
    return error.code === "transcription-failed"
      ? { message, code: "transcription-failed" }
      : { message };
  }
  return {
    message: resolve(msg("Could not transcribe this recording.")),
    code: "transcription-failed",
  };
}

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export class VoiceInputController {
  private readonly dependencies: VoiceInputControllerDependencies;
  private state: VoiceInputState = IDLE_STATE;
  private operationToken = 0;
  private sessionToken: VoiceInputSession | null = null;
  private transcription: PreparedVoiceTranscription | null = null;
  private recordingHandler: VoiceRecordingHandler | null = null;
  private namingTranscriber: VoiceNamingSource | null = null;
  private liveTranscription: Promise<{ text: string | null } | { error: unknown }> | null = null;
  private transcriptionAbortController: AbortController | null = null;
  private postProcessingAbortController: AbortController | null = null;
  private skipPostProcessingRequested = false;
  private capturedDraft: VoiceDraftSnapshot | null = null;
  private recordingUri: string | null = null;
  private uriBeforePrepare: string | null | undefined;
  private readonly ownedRecordingUris = new Set<string>();
  private recordingConfigured = false;
  private finishing = false;
  private retryRecording: {
    uri: string;
    ownerKey: string;
    transcription: PreparedVoiceTranscription;
  } | null = null;

  constructor(dependencies: VoiceInputControllerDependencies) {
    this.dependencies = dependencies;
  }

  private get resolve(): M {
    return this.dependencies.resolve ?? mFallback;
  }

  private text(message: string): string {
    return this.resolve(message);
  }

  get currentState(): VoiceInputState {
    return this.state;
  }

  async start(): Promise<void> {
    if (this.state.phase !== "idle" && this.state.phase !== "error") return;
    const initiatingDraft = this.dependencies.readDraft();
    if (!initiatingDraft) {
      this.setError(
        this.text(msg("This draft is no longer available.")),
        "retry",
        "draft-unavailable",
      );
      return;
    }
    let sessionToken: VoiceInputSession | null = null;
    const operationToken = ++this.operationToken;
    this.setState({ phase: "preparing", error: null, errorAction: null });

    try {
      for (
        let previousSession = activeSession;
        previousSession?.abandoned;
        previousSession = activeSession
      ) {
        await previousSession.released;
        if (!this.isCurrent(operationToken)) return;
      }
      sessionToken = acquireSession();
      if (!sessionToken) {
        this.setError(
          this.text(msg("Another voice recording is already active.")),
          "retry",
          "already-recording",
        );
        return;
      }
      this.sessionToken = sessionToken;
      const abortController = new AbortController();
      this.transcriptionAbortController = abortController;

      this.recordingHandler = this.dependencies.getRecordingHandler?.() ?? null;
      if (this.recordingHandler) {
        try {
          this.namingTranscriber = this.dependencies.getNamingTranscriber?.() ?? null;
        } catch {
          // A missing transcription destination must never prevent recording.
          this.namingTranscriber = null;
        }
      }
      if (
        this.retryRecording &&
        (this.recordingHandler || this.retryRecording.ownerKey !== initiatingDraft.ownerKey)
      ) {
        this.retryRecording = null;
        this.deleteOwnedRecordings();
      }
      if (this.retryRecording) {
        this.recordingUri = this.retryRecording.uri;
        this.capturedDraft = initiatingDraft;
        this.transcription = this.retryRecording.transcription;
        this.retryRecording = null;
        await this.finishRecording(true, this.recordingUri);
        return;
      }
      const transcriber = this.recordingHandler ? null : this.dependencies.getTranscriber();
      if (!transcriber && !this.recordingHandler) {
        this.setError(this.text(msg("Voice transcription is not available.")), null, "unavailable");
        return;
      }

      const permission = await this.dependencies.requestPermission();
      if (!this.isCurrent(operationToken)) return;
      if (this.dependencies.canStart?.() === false) return this.cancel();
      if (!permission.granted) {
        this.setError(
          this.text(msg("Microphone access is required for voice input.")),
          permission.canAskAgain ? "retry" : "settings",
          "microphone-blocked",
        );
        return;
      }

      try {
        if (transcriber)
          this.transcription = await runTranscriptionOperation(() =>
            transcriber.prepare({ signal: abortController.signal }),
          );
      } catch (error) {
        if (this.isCurrent(operationToken))
          this.setFailure(preparationFailure(error, this.resolve), "retry");
        return;
      }
      if (!this.isCurrent(operationToken)) return;

      await this.dependencies.configureRecording();
      this.recordingConfigured = true;
      if (!this.isCurrent(operationToken)) return;
      this.uriBeforePrepare = this.dependencies.recorder.uri;
      await this.dependencies.recorder.prepareToRecordAsync(abortController.signal);
      if (!this.isCurrent(operationToken)) return;
      if (this.dependencies.canStart?.() === false) return this.cancel();
      this.recordingUri = this.dependencies.recorder.uri;
      this.rememberRecordingUri(this.recordingUri);

      const capturedDraft = this.dependencies.readDraft();
      if (!capturedDraft || capturedDraft.ownerKey !== initiatingDraft.ownerKey) {
        this.setError(
          this.text(msg("This draft is no longer available.")),
          "retry",
          "draft-unavailable",
        );
        return;
      }
      this.capturedDraft = capturedDraft;
      if (this.transcription?.start && this.recordingUri) {
        const start = this.transcription.start;
        const uri = this.recordingUri;
        this.liveTranscription = runTranscriptionOperation(() =>
          start(uri, { signal: abortController.signal }),
        ).then(
          (text) => ({ text }),
          (error: unknown) => {
            if (this.isCurrent(operationToken) && this.state.phase === "recording") {
              const failure = transcriptionFailure(error, this.resolve);
              void this.discardRecording(failure.message, failure.code);
            }
            return { error };
          },
        );
      }
      this.dependencies.recorder.record();
      this.setState({ phase: "recording", error: null, errorAction: null });
    } catch (error) {
      if (!this.isCurrent(operationToken)) return;
      if (isMicrophonePermissionError(error))
        this.setError(this.text(MICROPHONE_PERMISSION_ERROR), "retry", "microphone-blocked");
      else if (isMicrophoneNotFoundError(error))
        this.setError(this.text(msg("No microphone found.")), "settings", "microphone-missing");
      else
        this.setError(this.text(msg("Could not start voice recording.")), "retry", "start-failed");
    } finally {
      if (sessionToken && this.sessionToken === sessionToken) {
        // Idle here is a failed start cancelled from inside `onStateChange`.
        if (
          this.isCurrent(operationToken) &&
          (this.state.phase === "error" || this.state.phase === "idle")
        ) {
          await this.releaseResources();
        } else if (!this.isCurrent(operationToken) && !this.finishing) {
          await this.releaseResources();
        }
      }
    }
  }

  stop(): Promise<void> {
    if (this.state.phase !== "recording") return Promise.resolve();
    return this.finishRecording(false, null);
  }

  cancel(): void {
    switch (this.state.phase) {
      case "idle":
        return;
      case "error":
        this.retryRecording = null;
        this.deleteOwnedRecordings();
        this.setState(IDLE_STATE);
        return;
      case "preparing":
        this.invalidateOperation();
        this.setState(IDLE_STATE);
        return;
      case "recording":
        this.discardRecording(null);
        return;
      case "transcribing":
      case "post-processing":
        this.invalidateOperation();
        this.setState(IDLE_STATE);
        return;
    }
  }

  skipPostProcessing(): void {
    if (this.state.phase !== "post-processing") return;
    this.skipPostProcessingRequested = true;
    this.postProcessingAbortController?.abort();
  }

  interruptRecording(
    message?: string,
    completedUri: string | null = null,
    code?: VoiceInputErrorCode,
  ): Promise<void> | void {
    const failure: VoiceInputFailure =
      message === undefined
        ? { message: this.text(msg("Voice recording was interrupted.")), code: "interrupted" }
        : code === undefined
          ? { message }
          : { message, code };
    if (this.state.phase === "preparing") {
      this.invalidateOperation();
      this.setFailure(failure, "retry");
      return;
    }
    if (this.state.phase !== "recording") return;
    this.rememberRecordingUri(completedUri);
    this.recordingUri = completedUri ?? this.recordingUri;
    return this.discardRecording(failure.message, failure.code);
  }

  appMovedToBackground(): Promise<void> | void {
    return this.interruptRecording(
      this.state.phase === "preparing"
        ? this.text(msg("Voice input stopped when the app moved to the background."))
        : undefined,
    );
  }

  handleRecorderStatus(status: VoiceRecorderStatus): Promise<void> | void {
    if (this.state.phase !== "recording") return;
    if (status.url && this.recordingUri && status.url !== this.recordingUri) return;
    if (status.hasError) {
      return this.interruptRecording(status.error ?? undefined, status.url);
    }
    if (status.isFinished) {
      if (!status.url) {
        return this.interruptRecording();
      }
      return this.finishRecording(true, status.url);
    }
  }

  ownerChanged(): void {
    if (this.state.phase === "idle") return;
    this.cancel();
  }

  dispose(): void {
    switch (this.state.phase) {
      case "idle":
        return;
      case "error":
        this.cancel();
        return;
      case "recording":
        this.discardRecording(null);
        return;
      default:
        this.invalidateOperation();
        this.setState(IDLE_STATE);
    }
  }

  private async finishRecording(
    alreadyStopped: boolean,
    completedUri: string | null,
  ): Promise<void> {
    if (this.finishing || (this.state.phase !== "recording" && this.state.phase !== "preparing"))
      return;
    this.finishing = true;
    let retainedUri: string | undefined;
    const operationToken = this.operationToken;
    this.setState({ phase: "transcribing", error: null, errorAction: null });

    try {
      if (!alreadyStopped) await this.dependencies.recorder.stop();
      await this.releaseAudioSession();
      this.recordingUri = completedUri ?? this.dependencies.recorder.uri ?? this.recordingUri;
      this.rememberRecordingUri(this.recordingUri);
      if (!this.isCurrent(operationToken)) return;
      const transcription = this.transcription;
      const recordingUri = this.recordingUri;
      if (this.recordingHandler && recordingUri && this.transcriptionAbortController) {
        if (this.dependencies.readDraft()?.ownerKey !== this.capturedDraft?.ownerKey) {
          this.setError(
            this.text(msg("This draft is no longer available.")),
            "retry",
            "draft-unavailable",
          );
          return;
        }
        const file = await this.recordingHandler(recordingUri, {
          signal: this.transcriptionAbortController.signal,
        });
        if (this.isCurrent(operationToken)) {
          if (file && this.namingTranscriber) {
            retainVoiceRecording(
              file,
              recordingUri,
              this.namingTranscriber,
              this.dependencies.deleteRecording,
            );
            retainedUri = recordingUri;
          }
          this.setState(IDLE_STATE);
        }
        return;
      }
      if (
        !transcription ||
        (!transcription.streaming && !recordingUri) ||
        !this.transcriptionAbortController ||
        !this.capturedDraft
      ) {
        this.setError(
          this.text(msg("Could not finish voice recording.")),
          "retry",
          "finish-failed",
        );
        return;
      }

      const signal = this.transcriptionAbortController.signal;
      const capturedDraft = this.capturedDraft;
      let transcript: string;
      try {
        const live = this.liveTranscription ? await this.liveTranscription : null;
        if (live && "error" in live) throw live.error;
        transcript =
          live?.text ??
          (await runTranscriptionOperation(() =>
            transcription.streaming
              ? transcription.streaming.finish({ signal })
              : transcription.transcribe(recordingUri!, { signal }),
          ));
      } catch (error) {
        if (this.isCurrent(operationToken)) {
          if (
            this.dependencies.retryFailedRecording &&
            errorCode(error) !== "preparation-failed" &&
            !this.liveTranscription &&
            !transcription.streaming &&
            recordingUri
          ) {
            this.retryRecording = {
              uri: recordingUri,
              ownerKey: capturedDraft.ownerKey,
              transcription,
            };
          }
          this.setFailure(transcriptionFailure(error, this.resolve), "retry");
        }
        return;
      }
      if (!this.isCurrent(operationToken)) return;

      const postProcessingAbortController = new AbortController();
      const cleanup =
        transcript.trim().length > 0
          ? this.dependencies.postProcess?.(transcript, {
              signal: postProcessingAbortController.signal,
              draft: capturedDraft,
            })
          : null;
      if (cleanup) {
        this.setState({ phase: "post-processing", error: null, errorAction: null });
        this.postProcessingAbortController = postProcessingAbortController;
        this.skipPostProcessingRequested = false;
        const rawTranscript = transcript;
        try {
          // Skip resolves immediately with the raw transcript; the abort signal tells the
          // provider request to stop but its settlement is not awaited.
          transcript = await Promise.race([
            cleanup,
            new Promise<string>((resolve) =>
              postProcessingAbortController.signal.addEventListener(
                "abort",
                () => resolve(rawTranscript),
                { once: true },
              ),
            ),
          ]);
        } catch (error) {
          if (!this.skipPostProcessingRequested) {
            this.dependencies.onPostProcessingError?.(error);
          }
        }
        if (!this.isCurrent(operationToken)) return;
      }

      const result = resolveTranscriptCommit(
        capturedDraft,
        this.dependencies.readDraft(),
        transcript,
        transcription.locale,
      );
      if (result.kind === "stale") {
        this.setError(
          this.text(
            msg("The draft changed while voice input was running. The transcript was not added."),
          ),
          "retry",
          "draft-changed",
        );
        return;
      }
      if (result.kind === "empty") {
        this.setError(this.text(msg("No speech was detected.")), "retry", "no-speech");
        return;
      }

      this.dependencies.commitDraft(result.text, result.selection);
      this.setState(IDLE_STATE);
    } catch (error) {
      if (this.isCurrent(operationToken)) {
        if (this.recordingHandler && isVoiceTranscriptionError(error)) {
          this.setFailure(transcriptionFailure(error, this.resolve), "retry");
          return;
        }
        this.setError(
          this.text(msg("Could not finish voice recording.")),
          "retry",
          "finish-failed",
        );
      }
    } finally {
      this.finishing = false;
      await this.releaseResources(retainedUri);
    }
  }

  private async discardRecording(
    error: string | null,
    errorCode?: VoiceInputErrorCode,
  ): Promise<void> {
    this.invalidateOperation();
    this.setState(
      error
        ? errorCode === undefined
          ? { phase: "error", error, errorAction: "retry" }
          : { phase: "error", error, errorAction: "retry", errorCode }
        : { phase: "idle", error: null, errorAction: null },
    );
    await this.releaseResources();
  }

  private async releaseResources(retainedUri?: string): Promise<void> {
    if (this.sessionToken) this.sessionToken.abandoned = true;
    this.transcriptionAbortController?.abort();
    this.postProcessingAbortController?.abort();
    this.rememberRecordingUri(this.recordingUri);
    // A cancelled or failed start can still expose the previous draft's recording.
    if (this.uriBeforePrepare !== undefined) {
      try {
        const uri = this.dependencies.recorder.uri;
        if (uri !== this.uriBeforePrepare) this.rememberRecordingUri(uri);
      } catch {}
      this.uriBeforePrepare = undefined;
    }
    if (this.recordingConfigured) {
      try {
        await this.dependencies.recorder.stop();
      } catch {}
    }
    await this.liveTranscription;
    this.liveTranscription = null;
    this.recordingUri = null;
    if (retainedUri) this.ownedRecordingUris.delete(retainedUri);
    this.deleteOwnedRecordings();
    await this.releaseAudioSession();
    releaseSession(this.sessionToken);
    this.sessionToken = null;
    this.capturedDraft = null;
    this.transcription = null;
    this.recordingHandler = null;
    this.namingTranscriber = null;
    this.transcriptionAbortController = null;
    this.postProcessingAbortController = null;
    this.skipPostProcessingRequested = false;
  }

  private deleteOwnedRecordings(): void {
    for (const uri of this.ownedRecordingUris) {
      if (uri === this.retryRecording?.uri) continue;
      try {
        this.dependencies.deleteRecording(uri);
      } catch {}
    }
    this.ownedRecordingUris.clear();
    if (this.retryRecording) this.ownedRecordingUris.add(this.retryRecording.uri);
  }

  private rememberRecordingUri(uri: string | null): void {
    if (uri) this.ownedRecordingUris.add(uri);
  }

  private async releaseAudioSession(): Promise<void> {
    if (!this.recordingConfigured) return;
    try {
      await this.dependencies.releaseRecording();
      this.recordingConfigured = false;
    } catch {}
  }

  private invalidateOperation(): void {
    this.operationToken += 1;
    if (this.sessionToken) this.sessionToken.abandoned = true;
    this.transcriptionAbortController?.abort();
    this.postProcessingAbortController?.abort();
  }

  private isCurrent(operationToken: number): boolean {
    return operationToken === this.operationToken;
  }

  private setError(
    error: string,
    errorAction: VoiceInputState["errorAction"],
    errorCode?: VoiceInputErrorCode,
  ): void {
    this.setState(
      errorCode === undefined
        ? { phase: "error", error, errorAction }
        : { phase: "error", error, errorAction, errorCode },
    );
  }

  private setFailure(failure: VoiceInputFailure, errorAction: VoiceInputState["errorAction"]) {
    this.setError(failure.message, errorAction, failure.code);
  }

  private setState(state: VoiceInputState): void {
    if ((state.phase === "idle" || state.phase === "error") && this.sessionToken) {
      this.sessionToken.abandoned = true;
    }
    this.state = state;
    this.dependencies.onStateChange(state);
  }
}

export function resetVoiceInputGlobalsForTests(): void {
  activeSession = null;
  activeTranscriptionOperation = null;
}
