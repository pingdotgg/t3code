import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  transitionVoiceMode,
  VOICE_MODE_OFF,
  voiceModeNeedsClock,
  voiceModeView,
  type VoiceModeDictation,
  type VoiceModeEffect,
  type VoiceModeEvent,
  type VoiceModeNotice,
  type VoiceModeState,
  type VoiceModeTurn,
  type VoiceModeView,
} from "@t3tools/client-runtime/voice-mode";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { getMessages, msg } from "gt-react";

import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { loadSystemVoices, primeReadAloud, readAloudController } from "../speech/readAloud";
import type { VoiceInputSession } from "../speech/voiceInputSession";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads";
import { toastManager } from "../components/ui/toast";

/** The thread composer that voice mode listens and sends through. */
export type VoiceModeHost = {
  readonly threadRef: ScopedThreadRef;
  /** The dictation owner key of the composer's draft, read when a recording starts. */
  readonly ownerKey: () => string;
  /** The session the composer records with, once it has a transcription destination. */
  readonly session: () => VoiceInputSession | null;
  /** The microphone button: records, or shows the setup that recording needs. */
  readonly startDictation: () => Promise<void>;
  /** Send while recording: the transcript is sent once dictation finishes it. */
  readonly submit: () => void;
  readonly cancelDictation: () => void;
  readonly openVoiceSettings: (section: "transcription" | "read-aloud") => void;
};

const TICK_MS = 250;
// The completed run's reply can reach the thread detail a moment after its status.
const REPLY_WAIT_MS = 10_000;

// A thread can be open in two composers at once, such as a side chat and the main view.
const hosts = new Map<string, ReadonlyArray<VoiceModeHost>>();
const hostKey = scopedThreadKey;

let state: VoiceModeState = VOICE_MODE_OFF;
let view: VoiceModeView = { phase: "off" };
let host: VoiceModeHost | null = null;
const listeners = new Set<() => void>();
let releaseWatchers: (() => void) | null = null;
let releaseDictation: (() => void) | null = null;
let clock: ReturnType<typeof setInterval> | null = null;
let lastDictation: VoiceModeDictation | null = null;
// The recording voice mode follows, which the composer stops owning once it shows another thread.
let followed: { readonly session: VoiceInputSession; readonly ownerKey: string } | null = null;
// The draft voice mode last started a recording for, known before that recording has a session.
let listeningOwner: string | null = null;

/** The composer now mounted for `started`'s thread; a second composer for it replaces the first. */
function liveHost(started: VoiceModeHost): VoiceModeHost | null {
  return host && hostKey(host.threadRef) === hostKey(started.threadRef) ? host : null;
}

function sameView(a: VoiceModeView, b: VoiceModeView) {
  return (
    a.phase === b.phase &&
    (a.phase === "off" || (b.phase !== "off" && a.threadKey === b.threadKey)) &&
    (a.phase !== "paused" || (b.phase === "paused" && a.reason === b.reason))
  );
}

function dispatch(event: VoiceModeEvent) {
  const current = host;
  const transition = transitionVoiceMode(state, event);
  state = transition.state;
  syncClock();
  const next = voiceModeView(state);
  if (!sameView(view, next)) {
    view = next;
    for (const listener of listeners) listener();
  }
  // Effects of the step that ended voice mode, such as releasing the microphone, still run.
  if (current) for (const effect of transition.effects) runEffect(effect, current);
  if (state.phase === "off" && host === current) stopWatching();
}

function syncClock() {
  const needs = voiceModeNeedsClock(state);
  if (needs && clock === null)
    clock = setInterval(() => dispatch({ type: "tick", at: Date.now() }), TICK_MS);
  else if (!needs && clock !== null) {
    clearInterval(clock);
    clock = null;
  }
}

function turnOf(shell: EnvironmentThreadShell | null): VoiceModeTurn {
  return {
    runId: shell?.latestRun?.runId ?? null,
    status: shell?.latestRun?.status ?? null,
    request: shell?.hasPendingApprovals ? "approval" : shell?.hasPendingUserInput ? "input" : null,
  };
}

function readDictation(session: VoiceInputSession | null, ownerKey: string): VoiceModeDictation {
  const snapshot = session?.getSnapshot();
  if (snapshot?.target?.ownerKey !== ownerKey)
    return { phase: "idle", errorCode: null, sendQueued: false };
  return {
    phase: snapshot.state.phase,
    errorCode: snapshot.state.errorCode ?? null,
    sendQueued: snapshot.sendPending,
  };
}

function followDictation(session: VoiceInputSession, ownerKey: string) {
  releaseDictation?.();
  followed = { session, ownerKey };
  lastDictation = readDictation(session, ownerKey);
  const onSnapshot = () => {
    const dictation = readDictation(session, ownerKey);
    if (
      lastDictation?.phase === dictation.phase &&
      lastDictation.errorCode === dictation.errorCode &&
      lastDictation.sendQueued === dictation.sendQueued
    )
      return;
    lastDictation = dictation;
    dispatch({ type: "dictation", at: Date.now(), dictation });
  };
  // Levels arrive about 20 times a second; they reach only the machine, never a React render.
  const onLevel = () => {
    if (state.phase !== "listening") return;
    const preview = session.getActivity().preview;
    // The session publishes its activity after this listener runs; the history already has the level.
    const levels = session.getLevelHistory();
    dispatch({
      type: "sample",
      at: Date.now(),
      level: levels[levels.length - 1] ?? 0,
      previewLength: preview ? preview.committed.length + preview.tentative.length : 0,
    });
  };
  const offSnapshot = session.subscribe(onSnapshot);
  const offLevel = session.subscribeLevel(onLevel);
  releaseDictation = () => {
    offSnapshot();
    offLevel();
  };
}

function stopWatching() {
  releaseWatchers?.();
  releaseWatchers = null;
  releaseDictation?.();
  releaseDictation = null;
  lastDictation = null;
  followed = null;
  listeningOwner = null;
  host = null;
}

function startWatching(current: VoiceModeHost) {
  host = current;
  const shellAtom = environmentThreadShells.quietThreadShellAtom(current.threadRef);
  const offShell = appAtomRegistry.subscribe(shellAtom, (shell) =>
    dispatch({ type: "turn", at: Date.now(), turn: turnOf(shell) }),
  );
  // A reading restarted from a clicked word or a new speed passes through idle within one task,
  // so the state is read once that task has settled.
  let readingQueued = false;
  const offReading = readAloudController.subscribe(() => {
    if (readingQueued) return;
    readingQueued = true;
    queueMicrotask(() => {
      readingQueued = false;
      if (liveHost(current))
        dispatch({ type: "reading", at: Date.now(), reading: readAloudController.getSnapshot() });
    });
  });
  // Closing or reloading the tab ends voice mode, which releases the microphone.
  const onPageHide = () => disableVoiceMode(current.threadRef);
  window.addEventListener("pagehide", onPageHide);
  releaseWatchers = () => {
    offShell();
    offReading();
    window.removeEventListener("pagehide", onPageHide);
  };
}

/**
 * The reply voice mode reads: the run's last finished assistant message that is not commentary.
 * With `orCommentary`, a run that ended on commentary alone gives that instead.
 */
function findReply(ref: ScopedThreadRef, runId: string, orCommentary = false) {
  const rows = appAtomRegistry.get(environmentThreadDetails.timelineVisibleTurnItemsAtom(ref));
  let fallback: { readonly messageId: string; readonly text: string } | null = null;
  for (let index = rows.length - 1; index >= 0; index--) {
    const item = rows[index]?.item;
    if (item?.type !== "assistant_message" || item.runId !== runId) continue;
    if (item.streaming) return undefined;
    if (!item.text.trim()) continue;
    if (item.phase !== "commentary" && item.delivery !== "async")
      return { messageId: item.messageId, text: item.text };
    fallback ??= { messageId: item.messageId, text: item.text };
  }
  return orCommentary ? (fallback ?? undefined) : undefined;
}

function waitForReply(ref: ScopedThreadRef, runId: string) {
  const found = findReply(ref, runId);
  if (found) return Promise.resolve(found);
  return new Promise<{ readonly messageId: string; readonly text: string } | null>((resolve) => {
    const atom = environmentThreadDetails.timelineVisibleTurnItemsAtom(ref);
    const finish = (value: { readonly messageId: string; readonly text: string } | null) => {
      clearTimeout(timer);
      off();
      resolve(value);
    };
    const off = appAtomRegistry.subscribe(atom, () => {
      const reply = findReply(ref, runId);
      if (reply) finish(reply);
    });
    // The final answer can trail its commentary, so commentary is read only once the wait is over.
    const timer = setTimeout(() => finish(findReply(ref, runId, true) ?? null), REPLY_WAIT_MS);
  });
}

/** The user's Read Aloud settings, or the system voice when Read Aloud is off; null without either. */
async function readingSettings(): Promise<ReadAloudSettings | null> {
  const settings = getClientSettings().readAloud;
  if (settings.provider !== "off") return settings;
  if (typeof speechSynthesis === "undefined") return null;
  await loadSystemVoices();
  return speechSynthesis.getVoices().length > 0
    ? { ...settings, provider: "system", voice: "" }
    : null;
}

let speakSettings: ReadAloudSettings | null = null;

async function resolveReply(current: VoiceModeHost, runId: string) {
  const [reply, settings] = await Promise.all([
    waitForReply(current.threadRef, runId),
    readingSettings(),
  ]);
  if (!liveHost(current)) return;
  speakSettings = settings;
  dispatch({
    type: "reply",
    at: Date.now(),
    runId,
    // The timeline's Read Aloud id, so its highlight and the reading bar follow this reading.
    reply: reply
      ? { readId: `${hostKey(current.threadRef)}:${reply.messageId}`, markdown: reply.text }
      : null,
    voice: settings !== null,
  });
}

async function showNotice(notice: VoiceModeNotice, current: VoiceModeHost | null) {
  const m = await getMessages();
  switch (notice.kind) {
    case "silence":
      toastManager.add({
        type: "info",
        title: m(msg("Voice mode turned off")),
        description: m(msg("Nothing was heard for 2 minutes.")),
      });
      return;
    case "not-sent":
      toastManager.add({
        type: "warning",
        title: m(msg("Voice mode turned off")),
        description: m(msg("Your message was not sent. It may still be in the composer.")),
      });
      return;
    case "read-error":
      toastManager.add({
        type: "error",
        title: m(msg("Could not read aloud")),
        ...(notice.message ? { description: notice.message } : {}),
      });
      return;
    case "no-voice":
      toastManager.add({
        type: "warning",
        title: m(msg("Replies cannot be read aloud")),
        description: m(
          msg("Choose a voice in Settings → Voice. Voice mode keeps listening and sending."),
        ),
        timeout: 10_000,
        ...(current
          ? {
              actionProps: {
                children: m(msg("Voice settings")),
                onClick: () => current.openVoiceSettings("read-aloud"),
              },
            }
          : {}),
      });
      return;
  }
}

function runEffect(effect: VoiceModeEffect, current: VoiceModeHost) {
  switch (effect.type) {
    case "start-listening": {
      // A reply already being read keeps the microphone closed until the reading ends.
      const reading = readAloudController.getSnapshot();
      if (reading.status === "loading" || reading.status === "playing") {
        dispatch({ type: "reading", at: Date.now(), reading });
        return;
      }
      const session = current.session();
      listeningOwner = current.ownerKey();
      if (session) followDictation(session, listeningOwner);
      // Attempts count from one each time voice mode turns on, so they cannot tell two times apart.
      const watching = releaseWatchers;
      void current.startDictation().finally(() => {
        const live = liveHost(current);
        if (!live || releaseWatchers !== watching) return;
        const latest = live.session();
        if (latest && latest !== session) followDictation(latest, live.ownerKey());
        dispatch({
          type: "listen-settled",
          at: Date.now(),
          attempt: effect.attempt,
          dictation: readDictation(latest, live.ownerKey()),
        });
      });
      return;
    }
    case "submit":
      current.submit();
      return;
    case "cancel-listening": {
      // A first recording gets its session while it starts, after there was one to follow.
      const session = followed?.session ?? current.session();
      const owner = followed?.ownerKey ?? listeningOwner;
      if (session && owner !== null && session.ownerKey === owner) session.cancel();
      // Also drops a start still waiting on setup, which would record after voice mode ended.
      // A composer that shows another thread by now keeps that thread's own dictation.
      if (owner === null || current.ownerKey() === owner) current.cancelDictation();
      return;
    }
    case "find-reply":
      void resolveReply(current, effect.runId);
      return;
    case "speak": {
      const settings = speakSettings;
      if (!settings) return;
      // A recording begun by hand is not read over; the machine takes it as the next utterance.
      const session = current.session();
      if (session) {
        listeningOwner = current.ownerKey();
        followDictation(session, listeningOwner);
        const dictation = readDictation(session, listeningOwner);
        if (dictation.phase === "preparing" || dictation.phase === "recording") {
          dispatch({ type: "dictation", at: Date.now(), dictation });
          return;
        }
      }
      // An earlier reading plays on while this reply waits for its words, and its end would open the
      // microphone.
      readAloudController.stop();
      void readAloudController.start(effect.readId, effect.markdown, settings).then(() => {
        if (liveHost(current))
          dispatch({
            type: "speak-settled",
            at: Date.now(),
            readId: effect.readId,
            reading: readAloudController.getSnapshot(),
          });
      });
      return;
    }
    case "stop-speaking":
      // Also cancels a reading still loading its words, which reports idle until it starts.
      readAloudController.stop();
      return;
    case "notice":
      void showNotice(effect.notice, current);
      return;
  }
}

/** The thread composer offers voice mode while it is mounted. */
export function registerVoiceModeHost(next: VoiceModeHost): () => void {
  const key = hostKey(next.threadRef);
  hosts.set(key, [...(hosts.get(key) ?? []), next]);
  if (host && hostKey(host.threadRef) === key) host = next;
  for (const listener of listeners) listener();
  return () => {
    const rest = (hosts.get(key) ?? []).filter((mounted) => mounted !== next);
    if (rest.length > 0) hosts.set(key, rest);
    else hosts.delete(key);
    if (host === next) {
      const other = rest.at(-1);
      // The thread's last composer left: another thread is open, so voice mode ends.
      if (other) host = other;
      else dispatch({ type: "disable" });
    }
    for (const listener of listeners) listener();
  };
}

/** The composer records with another session, such as after its transcription destination changed. */
export function voiceModeSessionChanged(session: VoiceInputSession | null) {
  if (!host || host.session() !== session || followed?.session === session) return;
  // A recording the previous session still has open is followed until it ends.
  if (followed && voiceInputBlocksSubmission(followed.session.state)) return;
  const ownerKey = host.ownerKey();
  if (session) followDictation(session, ownerKey);
  dispatch({ type: "dictation", at: Date.now(), dictation: readDictation(session, ownerKey) });
}

export function enableVoiceMode(ref: ScopedThreadRef) {
  const next = hosts.get(hostKey(ref))?.at(-1);
  if (!next) return;
  primeReadAloud();
  if (state.phase !== "off") dispatch({ type: "disable" });
  startWatching(next);
  const shell = appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(ref));
  dispatch({ type: "enable", threadKey: hostKey(ref), at: Date.now(), turn: turnOf(shell) });
}

export function disableVoiceMode(ref?: ScopedThreadRef) {
  if (state.phase === "off" || (ref && state.threadKey !== hostKey(ref))) return;
  dispatch({ type: "disable" });
}

/** The voice mode control, palette action and shortcut: turns it on, or does what its state offers. */
export function toggleVoiceMode(ref: ScopedThreadRef) {
  if (state.phase === "off" || state.threadKey !== hostKey(ref)) enableVoiceMode(ref);
  else dispatch({ type: "toggle", at: Date.now() });
}

/** Escape stops a reading and returns to listening; false when voice mode has no use for it. */
export function voiceModeTakesEscape(ref: ScopedThreadRef): boolean {
  if (state.phase !== "speaking" || state.threadKey !== hostKey(ref)) return false;
  dispatch({ type: "escape", at: Date.now() });
  return true;
}

/**
 * Send pressed by hand while voice mode listens and nothing was said yet: sends the typed draft on
 * its own and closes the recording, which stays open when the draft could not be sent. False when
 * the recording has speech to send with it.
 */
export function voiceModeSendsTyped(ref: ScopedThreadRef, send: () => boolean): boolean {
  if (state.phase !== "listening" || state.threadKey !== hostKey(ref)) return false;
  if (state.endpointer.lastSpeechAt !== null || state.submittedAt !== null) return false;
  if (send()) dispatch({ type: "send-typed", at: Date.now() });
  return true;
}

export function subscribeVoiceMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getVoiceModeView = (): VoiceModeView => view;

export function voiceModeHostAvailable(ref: ScopedThreadRef | null): boolean {
  return ref !== null && hosts.has(hostKey(ref));
}
