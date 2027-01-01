import {
  messageFromError,
  resolveMarkedText,
  translatableMessage,
  type MarkedText,
} from "../errors/translatable.ts";
import * as Schema from "effect/Schema";
import { replaceTextRange } from "@t3tools/shared/composerTrigger";

import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
} from "./transcription.ts";
import { msg, type M } from "gt-i18n";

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
  readonly i18nMessage?: MarkedText;
  readonly errorAction: "retry" | "settings" | null;
  readonly errorCode?: VoiceInputErrorCode;
};

export type VoiceInputFailure = ReturnType<typeof messageFromError> & {
  readonly code?: VoiceInputErrorCode | undefined;
};

export function resolveVoiceInputState(state: VoiceInputState, m: M): VoiceInputState {
  return state.i18nMessage === undefined
    ? state
    : { ...state, error: resolveMarkedText(state.i18nMessage, m) };
}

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
  /** The editor shows spoken words between the existing draft and newly typed text. */
  readonly typedAfterPreview?: boolean;
  /** How a transcript added at the end of `text` must be separated to keep its formatting. */
  readonly appendBoundary?:
    | ((text: string, transcript: string) => "line" | "mark" | "space" | undefined)
    | undefined;
};

/** The word index stays stable when a partial word grows or gains punctuation. */
export type TranscriptAnchor = VoiceDraftSnapshot & {
  readonly firstWord: number;
  /** The user edited or removed these words in the composer. */
  readonly edited?: boolean;
};

export const TRANSCRIPT_WORD_PATTERN =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)(\s*)/gu;

/** Slice the same cumulative transcript for the live text and the final edit. */
export function transcriptRanges(text: string, anchors: readonly TranscriptAnchor[]) {
  const words = anchors.length > 1 ? Array.from(text.matchAll(TRANSCRIPT_WORD_PATTERN)) : [];
  const startOf = (index: number) => (index === 0 ? 0 : (words[index]?.index ?? text.length));
  return anchors.map((anchor, index) => ({
    anchor,
    start: startOf(anchor.firstWord),
    end: index + 1 < anchors.length ? startOf(anchors[index + 1]!.firstWord) : text.length,
  }));
}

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
  options: { readonly signal: AbortSignal; readonly durationMillis?: number },
) => Promise<void | "cancelled">;

export type VoiceInputControllerDependencies = {
  readonly recorder: VoiceRecorder;
  readonly recordingDurationMillis?: () => number | undefined;
  /** Chosen once per recording. A file attachment bypasses all transcription services. */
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
  /** An editor with uncommitted input can defer the final draft read until that input settles. */
  readonly waitForDraft?: (signal: AbortSignal) => Promise<void> | undefined;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly commitDraft: (
    text: string,
    selection: VoiceDraftSnapshot["selection"],
    rebase?: (draft: VoiceDraftSnapshot, edit?: "paste") => TranscriptCommitResult,
  ) => void;
  /** Fires before returning to idle, only after a recording or transcript reached the draft. */
  readonly onDraftCommitted?: () => void;
  readonly onStateChange: (state: VoiceInputState) => void;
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

export function resolveTranscriptRange(
  captured: Pick<VoiceDraftSnapshot, "text" | "selection">,
  currentText: string,
): VoiceDraftSnapshot["selection"] {
  if (currentText === captured.text) {
    // A select-all is usually left over from copying the draft. Append in that case.
    const { start, end } = captured.selection;
    return start === 0 && end === currentText.length ? { start: end, end } : captured.selection;
  }
  // Preserve edits made while recording, even if repeated text makes the offset ambiguous.
  const end = Math.max(
    mapPosition(captured.text, currentText, captured.selection.end, false),
    mapPosition(captured.text, currentText, captured.selection.end, true),
  );
  return { start: end, end };
}

export function resolveTranscriptCommit(
  captured: VoiceDraftSnapshot,
  current: VoiceDraftSnapshot | null,
  transcript: string,
  locale: string,
  edit?: "paste",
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
  // A select-all is usually left over from copying the draft, not a request to replace it.
  const coversDraft = ({ start, end }: VoiceDraftSnapshot["selection"]) =>
    text.length > 0 && start === 0 && end === text.length;
  const keepsDraft = unchanged && coversDraft(captured.selection);
  // Leave the transcript with the caret after it, unless a native paste still targets the selection.
  const selection =
    keepsDraft && !edit && coversDraft(current.selection)
      ? { start: text.length, end: text.length }
      : current.selection;
  const { start, end } = resolveTranscriptRange(captured, text);
  const pasteSpansStart = edit === "paste" && selection.start < start && selection.end > start;
  const isEmptySelection = start === end;
  const language = locale.split(/[-_]/)[0]!.toLowerCase();
  let insertion = replacement;
  const boundary =
    isEmptySelection && end === text.length && captured.appendBoundary?.(text, replacement);
  if (boundary === "line") {
    insertion = `\n${replacement}`;
  } else if (boundary === "space") {
    insertion = ` ${replacement}`;
  } else if (isEmptySelection && !WORD_SPACELESS_LANGUAGES.has(language)) {
    const auto = language === "auto";
    // Auto has no resolved locale: space known word-separated scripts without changing CJK.
    // Bengali and Devanagari vowel signs also match \p{M}; (?!\p{M}) keeps the base match linear,
    // and (?!\p{Pd}) keeps a Hebrew maqaf (a dash, not a word end) joined to the next word.
    const caret = pasteSpansStart ? selection.end : start;
    let leftBase = caret;
    while (leftBase > 0 && /\p{M}/u.test(text[leftBase - 1]!)) leftBase -= 1;
    const left = text.slice(Math.max(0, leftBase - 3), caret);
    const right = text.slice(caret, caret + 3);
    const leftEdge = auto
      ? /(?:(?![\p{M}\p{Pd}])[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}0-9]\p{M}*|[.!?,:;)\]}'"।॥؟،؛۔])$/u
      : /(?:\p{L}|\p{M}|\p{N}|[.!?,:;)\]}'"।॥؟،؛۔])$/u;
    const rightEdge = auto
      ? /^(?:[([{'"]|(?!\p{P})[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}0-9])/u
      : /^[\p{L}\p{M}\p{N}([{'"]/u;
    // Curly quotes and guillemets point either way across languages (»…« in German, ”…” in
    // Swedish), so a mark closes when it hugs the text before it and opens when it hugs the text after.
    // French spaces « and » from their word, so a no-break space still hugs, and in French any space does.
    // A French « or ‹ before the caret always opens, so the dictated word is spaced from it.
    const french = language === "fr";
    const closesQuote = french
      ? /(?:[^\s\p{Ps}\p{Pi}](?:[“”»›…]|\p{Zs}[»›])|[«‹])$/u
      : /[^\s\p{Ps}\p{Pi}](?:[“”«»‹›…]|[\u00A0\u202F][»›])$/u;
    const opensQuote = french
      ? /^(?:[“”«»‹›„]|[«‹]\p{Zs})[\p{L}\p{N}]/u
      : /^(?:[“”«»‹›„]|[«‹][\u00A0\u202F])[\p{L}\p{N}]/u;
    // Percent and currency symbols only close a value after a digit (keeping `$HOME`, `echo 5 $PATH`,
    // `€50`, `%s` intact); degree symbols and emoji always end a token before a dictated word.
    const leftSymbol =
      /(?:\p{N}(?:\p{Zs}?(?:[%‰‱٪]|(?!\$)\p{Sc})|[\u00A0\u202F]?\$)|[°℃℉]|[\p{Emoji_Presentation}\p{Extended_Pictographic}]\uFE0F?)$/u;
    const leftNeedsBoundary =
      (!auto ||
        /^(?!\p{P})[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}\p{N}]/u.test(
          replacement,
        )) &&
      (boundary === "mark" ||
        leftEdge.test(left) ||
        ((closesQuote.test(left) || leftSymbol.test(left)) && !/^\p{P}/u.test(replacement))) &&
      (captured.typedAfterPreview || !right || /^\s/.test(right));
    const rightNeedsBoundary =
      (!auto ||
        /(?![\p{M}\p{Pd}])[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}\p{N}]\p{M}*$/u.test(
          replacement,
        )) &&
      (rightEdge.test(right) || opensQuote.test(right)) &&
      (captured.typedAfterPreview || !left || /\s$/.test(left));
    insertion = `${leftNeedsBoundary ? " " : ""}${replacement}${rightNeedsBoundary ? " " : ""}`;
  }

  // A native paste still needs to replace its whole selection. Keep the selected
  // letters together immediately before the transcript until the paste succeeds.
  if (pasteSpansStart) {
    const tail = text.slice(end, selection.end);
    return {
      kind: "commit",
      text: text.slice(0, start) + tail + insertion + text.slice(Math.max(end, selection.end)),
      selection: { start: selection.start, end: start + tail.length },
    };
  }
  const result = replaceTextRange(text, start, end, insertion);
  // A selection's end is exclusive. Never expand it across the transcript, or the next paste
  // can erase the spoken words. A range split by the insertion becomes a caret after it.
  const after = (position: number) => result.cursor + Math.max(0, position - end);
  return {
    kind: "commit",
    text: result.text,
    selection:
      selection.start >= start
        ? { start: after(selection.start), end: after(selection.end) }
        : selection.end <= start
          ? selection
          : { start: result.cursor, end: result.cursor },
  };
}

/** Anchors count spoken words. Count only the ones the final transcript kept. */
function skipRemovedWords(
  anchors: readonly TranscriptAnchor[],
  spoken: string | undefined,
  transcript: string,
): readonly TranscriptAnchor[] {
  if (!spoken || anchors.length < 2) return anchors;
  const wordsOf = (text: string) =>
    Array.from(
      text.matchAll(TRANSCRIPT_WORD_PATTERN),
      ([, word]) => word!.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "") || word!,
    );
  const said = wordsOf(spoken);
  const kept = wordsOf(transcript);
  // Match from both ends, because either copy of a repeated word can be the one that was kept.
  let left = kept.length;
  const late = new Array<number>(said.length + 1).fill(left);
  for (let i = said.length - 1; i >= 0; i--) {
    if (said[i] === kept[left - 1]) left--;
    late[i] = left;
  }
  // The final transcript changed more than removed words, so the counts cannot be compared.
  if (left > 0) return anchors;
  const early: Array<number | undefined> = [];
  let matched = 0;
  said.forEach((word, i) => {
    if (word === kept[matched]) early[i + 1] = ++matched;
  });
  // Selected text is replaced by the first kept word, even if only removed words came before a split.
  const first = anchors[0]!;
  const selected = resolveTranscriptRange(first, first.text);
  const minimum = !first.edited && selected.start < selected.end ? 1 : 0;
  let previous = 0;
  return anchors.map((anchor) => {
    const known = Math.min(anchor.firstWord, said.length);
    // The word right before the split stays there if it can: "the link | link to the person".
    previous = Math.max(previous, early[known] ?? late[known]!, Math.min(known, minimum));
    return { ...anchor, firstWord: previous };
  });
}

function commitTranscriptParts(
  anchors: readonly TranscriptAnchor[],
  current: VoiceDraftSnapshot | null,
  transcript: string,
  locale: string,
  edit?: "paste",
): TranscriptCommitResult {
  if (!current || current.ownerKey !== anchors[0]?.ownerKey) return { kind: "stale" };
  if (anchors.length === 1)
    return resolveTranscriptCommit(anchors[0]!, current, transcript, locale, edit);
  // Insert right to left so earlier draft offsets still refer to the original text.
  // The initial selection is the only range that can replace draft text.
  // A subsequent caret inside that selection belongs after the replacement.
  const first = anchors[0]!;
  const replaced = resolveTranscriptRange(first, current.text);
  // Group before trimming so a shared caret keeps the recognizer's exact
  // separator, including the absence of a space in unsegmented scripts.
  const parts = new Map<number, { anchor: TranscriptAnchor; words: string }>();
  for (const { anchor, start, end } of transcriptRanges(transcript, anchors)) {
    if (anchor.edited || start === end) continue;
    const pos = resolveTranscriptRange(anchor, current.text).end;
    const offset =
      !first.edited && pos >= replaced.start && pos < replaced.end ? replaced.end : pos;
    const words = transcript.slice(start, end);
    const existing = parts.get(offset);
    if (existing) existing.words += words;
    else parts.set(offset, { anchor, words });
  }
  let draft = current;
  if (!parts.size && anchors.some((anchor) => anchor.edited)) {
    return { kind: "commit", text: current.text, selection: current.selection };
  }
  let result: TranscriptCommitResult = { kind: "empty" };
  for (const [offset, { anchor, words }] of [...parts].sort(([a], [b]) => b - a)) {
    result = resolveTranscriptCommit(
      {
        ...anchor,
        text: draft.text,
        selection: anchor === first ? replaced : { start: offset, end: offset },
      },
      draft,
      words,
      locale,
      edit,
    );
    if (result.kind !== "commit") return result;
    draft = { ownerKey: current.ownerKey, text: result.text, selection: result.selection };
  }
  return result;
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

function preparationFailure(error: unknown): VoiceInputFailure {
  if (error instanceof Error && error.message === "voice-operation-busy") {
    return {
      ...translatableMessage(msg("Voice transcription is still finishing. Try again shortly.")),
      code: "still-transcribing",
    };
  }
  if (errorCode(error) === "unsupported-locale") {
    return {
      ...translatableMessage(msg("Voice transcription is not available for this language.")),
      code: "language-unsupported",
    };
  }
  return isVoiceTranscriptionError(error) && error.message.trim()
    ? messageFromError(error)
    : {
        ...translatableMessage(msg("Could not prepare voice transcription.")),
        code: "start-failed",
      };
}

function transcriptionFailure(error: unknown): VoiceInputFailure {
  if (error instanceof Error && error.message === "voice-operation-busy") {
    return {
      ...translatableMessage(msg("Voice transcription is still finishing. Try again shortly.")),
      code: "still-transcribing",
    };
  }
  if (isVoiceTranscriptionError(error)) {
    const failure = messageFromError(error);
    return error.code === "transcription-failed"
      ? { ...failure, code: "transcription-failed" }
      : failure;
  }
  return {
    ...translatableMessage(msg("Could not transcribe this recording.")),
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
  private liveTranscription: Promise<{ text: string | null } | { error: unknown }> | null = null;
  private transcriptionAbortController: AbortController | null = null;
  private postProcessingAbortController: AbortController | null = null;
  private skipPostProcessingRequested = false;
  private capturedDraft: VoiceDraftSnapshot | null = null;
  private editedAnchors: readonly TranscriptAnchor[] | null = null;
  private recordingUri: string | null = null;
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

  get currentState(): VoiceInputState {
    return this.state;
  }

  get transcriptAnchors(): readonly TranscriptAnchor[] {
    return (
      this.editedAnchors ?? (this.capturedDraft ? [{ ...this.capturedDraft, firstWord: 0 }] : [])
    );
  }

  /** Keep the original draft for cleanup. Moving the caret only redirects future words. */
  setTranscriptAnchors(anchors: readonly TranscriptAnchor[]): void {
    if (
      anchors.length &&
      anchors.every((anchor) => anchor.ownerKey === this.capturedDraft?.ownerKey)
    ) {
      this.editedAnchors = anchors;
    }
  }

  async start(): Promise<void> {
    if (this.state.phase !== "idle" && this.state.phase !== "error") return;
    const initiatingDraft = this.dependencies.readDraft();
    if (!initiatingDraft) {
      this.setError(msg("This draft is no longer available."), "retry", "draft-unavailable");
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
          msg("Another voice recording is already active."),
          "retry",
          "already-recording",
        );
        return;
      }
      this.sessionToken = sessionToken;
      const abortController = new AbortController();
      this.transcriptionAbortController = abortController;

      this.recordingHandler = this.dependencies.getRecordingHandler?.() ?? null;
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
        this.setError(msg("Voice transcription is not available."), null, "unavailable");
        return;
      }

      const permission = await this.dependencies.requestPermission();
      if (!this.isCurrent(operationToken)) return;
      if (this.dependencies.canStart?.() === false) return this.cancel();
      if (!permission.granted) {
        this.setError(
          msg("Microphone access is required for voice input."),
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
        if (this.isCurrent(operationToken)) this.setFailure(preparationFailure(error), "retry");
        return;
      }
      if (!this.isCurrent(operationToken)) return;

      await this.dependencies.configureRecording();
      this.recordingConfigured = true;
      if (!this.isCurrent(operationToken)) return;
      await this.dependencies.recorder.prepareToRecordAsync(abortController.signal);
      if (!this.isCurrent(operationToken)) return;
      if (this.dependencies.canStart?.() === false) return this.cancel();
      this.recordingUri = this.dependencies.recorder.uri;
      this.rememberRecordingUri(this.recordingUri);

      const capturedDraft = this.dependencies.readDraft();
      if (!capturedDraft || capturedDraft.ownerKey !== initiatingDraft.ownerKey) {
        this.setError(msg("This draft is no longer available."), "retry", "draft-unavailable");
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
              void this.discardRecording(transcriptionFailure(error));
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
        this.setError(MICROPHONE_PERMISSION_ERROR, "retry", "microphone-blocked");
      else if (isMicrophoneNotFoundError(error))
        this.setError(msg("No microphone found."), "settings", "microphone-missing");
      else this.setError(msg("Could not start voice recording."), "retry", "start-failed");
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
    failure: VoiceInputFailure = {
      ...translatableMessage(msg("Voice recording was interrupted.")),
      code: "interrupted",
    },
    completedUri: string | null = null,
  ): Promise<void> | void {
    if (this.state.phase === "preparing") {
      this.invalidateOperation();
      this.setFailure(failure, "retry");
      return;
    }
    if (this.state.phase !== "recording") return;
    this.rememberRecordingUri(completedUri);
    this.recordingUri = completedUri ?? this.recordingUri;
    return this.discardRecording(failure);
  }

  appMovedToBackground(): Promise<void> | void {
    return this.interruptRecording(
      this.state.phase === "preparing"
        ? translatableMessage(msg("Voice input stopped when the app moved to the background."))
        : undefined,
    );
  }

  handleRecorderStatus(status: VoiceRecorderStatus): Promise<void> | void {
    if (this.state.phase !== "recording") return;
    if (status.url && this.recordingUri && status.url !== this.recordingUri) return;
    if (status.hasError) {
      return this.interruptRecording(
        status.error === null ? undefined : { message: status.error },
        status.url,
      );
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
    const operationToken = this.operationToken;
    this.setState({ phase: "transcribing", error: null, errorAction: null });

    let pendingRelease: Promise<void> | undefined;
    try {
      let durationMillis: number | undefined;
      if (this.recordingHandler && !alreadyStopped) {
        // Native meters reset on stop. If unavailable, the WAV fallback carries its own duration.
        try {
          durationMillis = this.dependencies.recordingDurationMillis?.();
        } catch {}
      }
      if (!alreadyStopped) await this.dependencies.recorder.stop();
      if (this.recordingHandler) pendingRelease = this.releaseAudioSession();
      else await this.releaseAudioSession();
      this.recordingUri = completedUri ?? this.dependencies.recorder.uri ?? this.recordingUri;
      this.rememberRecordingUri(this.recordingUri);
      if (!this.isCurrent(operationToken)) return;
      const transcription = this.transcription;
      const recordingUri = this.recordingUri;
      if (this.recordingHandler && recordingUri && this.transcriptionAbortController) {
        if (this.dependencies.readDraft()?.ownerKey !== this.capturedDraft?.ownerKey) {
          this.setError(msg("This draft is no longer available."), "retry", "draft-unavailable");
          return;
        }
        const result = await this.recordingHandler(recordingUri, {
          ...(durationMillis === undefined ? {} : { durationMillis }),
          signal: this.transcriptionAbortController.signal,
        });
        if (!this.isCurrent(operationToken)) return;
        if (result !== "cancelled") this.dependencies.onDraftCommitted?.();
        this.setState(IDLE_STATE);
        return;
      }
      if (
        !transcription ||
        (!transcription.streaming && !recordingUri) ||
        !this.transcriptionAbortController ||
        !this.capturedDraft
      ) {
        this.setError(msg("Could not finish voice recording."), "retry", "finish-failed");
        return;
      }

      const signal = this.transcriptionAbortController.signal;
      const capturedDraft = this.capturedDraft;
      let transcript: string;
      let spoken: string | undefined;
      // A live start that resolved without text leaves the recorded file as the only source.
      let fromFile = false;
      try {
        const live = this.liveTranscription ? await this.liveTranscription : null;
        if (live && "error" in live) throw live.error;
        fromFile = live?.text == null && !transcription.streaming;
        transcript =
          live?.text ??
          (await runTranscriptionOperation(() =>
            transcription.streaming
              ? transcription.streaming.finish({ signal }).then((final) => {
                  spoken = final.spoken;
                  return final.text;
                })
              : transcription.transcribe(recordingUri!, { signal }),
          ));
      } catch (error) {
        if (this.isCurrent(operationToken)) {
          if (
            this.dependencies.retryFailedRecording &&
            errorCode(error) !== "preparation-failed" &&
            fromFile &&
            recordingUri
          ) {
            this.retryRecording = {
              uri: recordingUri,
              ownerKey: capturedDraft.ownerKey,
              transcription,
            };
          }
          this.setFailure(transcriptionFailure(error), "retry");
        }
        return;
      }
      if (!this.isCurrent(operationToken)) return;

      const rawTranscript = transcript;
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

      const pendingInput = transcript.trim() ? this.dependencies.waitForDraft?.(signal) : undefined;
      if (pendingInput) {
        await pendingInput;
        if (!this.isCurrent(operationToken)) return;
      }
      const anchors = skipRemovedWords(this.transcriptAnchors, spoken, rawTranscript);
      // A rewrite that adds or removes words invalidates the live split
      // points. Prefer the original speech over moving words between lines
      // or putting deleted words back into an edited range.
      if (
        anchors.length > 1 &&
        transcript !== rawTranscript &&
        Array.from(transcript.matchAll(TRANSCRIPT_WORD_PATTERN)).length !==
          Array.from(rawTranscript.matchAll(TRANSCRIPT_WORD_PATTERN)).length
      ) {
        transcript = rawTranscript;
      }
      const result = commitTranscriptParts(
        anchors,
        this.dependencies.readDraft(),
        transcript,
        transcription.locale,
      );
      if (result.kind === "stale") {
        this.setError(
          msg("The draft changed while voice input was running. The transcript was not added."),
          "retry",
          "draft-changed",
        );
        return;
      }
      if (result.kind === "empty") {
        this.setError(msg("No speech was detected."), "retry", "no-speech");
        return;
      }

      const { locale } = transcription;
      this.dependencies.commitDraft(result.text, result.selection, (draft, edit) =>
        commitTranscriptParts(anchors, draft, transcript, locale, edit),
      );
      this.dependencies.onDraftCommitted?.();
      this.setState(IDLE_STATE);
    } catch (error) {
      if (this.isCurrent(operationToken)) {
        if (this.recordingHandler && isVoiceTranscriptionError(error)) {
          this.setFailure(transcriptionFailure(error), "retry");
          return;
        }
        this.setError(msg("Could not finish voice recording."), "retry", "finish-failed");
      }
    } finally {
      this.finishing = false;
      await this.releaseResources(pendingRelease);
    }
  }

  private async discardRecording(failure: VoiceInputFailure | null): Promise<void> {
    this.invalidateOperation();
    if (failure?.message) this.setFailure(failure, "retry");
    else this.setState(IDLE_STATE);
    await this.releaseResources();
  }

  private async releaseResources(pendingRelease?: Promise<void>): Promise<void> {
    if (this.sessionToken) this.sessionToken.abandoned = true;
    if (pendingRelease) await pendingRelease;
    this.transcriptionAbortController?.abort();
    this.postProcessingAbortController?.abort();
    this.rememberRecordingUri(this.recordingUri);
    try {
      this.rememberRecordingUri(this.dependencies.recorder.uri);
    } catch {}
    if (this.recordingConfigured) {
      try {
        await this.dependencies.recorder.stop();
      } catch {}
    }
    await this.liveTranscription;
    this.liveTranscription = null;
    this.recordingUri = null;
    this.deleteOwnedRecordings();
    await this.releaseAudioSession();
    releaseSession(this.sessionToken);
    this.sessionToken = null;
    this.capturedDraft = null;
    this.editedAnchors = null;
    this.transcription = null;
    this.recordingHandler = null;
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
    this.setFailure({ ...translatableMessage(error), code: errorCode }, errorAction);
  }

  private setFailure(failure: VoiceInputFailure, errorAction: VoiceInputState["errorAction"]) {
    this.setState({
      phase: "error",
      error: failure.message,
      errorAction,
      ...(failure.code === undefined ? {} : { errorCode: failure.code }),
      ...(failure.i18nMessage === undefined ? {} : { i18nMessage: failure.i18nMessage }),
    });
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
