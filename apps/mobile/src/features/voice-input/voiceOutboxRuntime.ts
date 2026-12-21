import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { CommandId, EnvironmentId, MessageId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { File, FileMode } from "expo-file-system";
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentSession } from "../../state/session";

import { uuidv4 } from "../../lib/uuid";
import { showVoiceDelivery, voiceUploadSupported } from "../../native/voiceUpload";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { VoiceLivePreview, type VoiceLiveClient } from "./voiceLivePreview";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { currentMessageAuthorName } from "../../state/message-author";
import {
  enqueueThreadOutboxMessage,
  threadOutboxManager,
  updateThreadOutboxMessage,
  type QueuedThreadMessage,
} from "../../state/thread-outbox";
import { removeThreadOutboxMessage } from "../../state/thread-outbox-removal";
import {
  isPendingDraftItem,
  VoiceOutbox,
  type VoiceHeldMessage,
  type VoiceOutboxItem,
  type VoiceServerClient,
} from "./voiceOutbox";
import { voiceOutboxFileStore } from "./voiceOutboxStore";
import { publishFailedVoiceMarkers } from "./voiceMarkerFailures";
import {
  collectVoiceMarkers,
  fillVoiceMarker,
  hasVoiceMarker,
  removeVoiceMarkers,
  voiceMarkersForDisplay,
  withVoiceMarkers,
  type VoiceMarkerFill,
} from "./voiceMarkers";
import { reportVoiceOutcome } from "../observability/problemAnalytics";
import {
  threadVoiceStatus,
  VOICE_MESSAGE_LABEL,
  voiceDeliveryNotice,
  voicePreviewText,
  voiceThreadStartOf,
} from "./voiceThreadMessages";
import {
  CLOUD_VOICE_ID,
  pickVoiceEnvironment,
  updateVoiceServers,
  type VoiceAccessAnswer,
  type VoiceServers,
} from "./voiceAccess";
import { appAwayMsSince } from "./appAwayClock";
import {
  createVoiceServerClient,
  readCloudExpiry,
  readVoiceServers,
  requestCloudAccess,
  writeCloudExpiry,
  writeVoiceServers,
} from "./voiceServer";

type VoiceClient = VoiceServerClient & VoiceLiveClient;

let servers: VoiceServers = new Map();
let legacyEnvironmentId: string | null = null;
const clients = new Map<string, { readonly url: string; readonly voiceClient: VoiceClient }>();
let started = false;
let deliveryKey: string | null = null;
const serverListeners = new Set<() => void>();
const draftSubmitListeners = new Set<(ownerKey: string) => void>();

/** The language a dictation is transcribed in, which also decides how its words are spaced. */
export function voiceDraftLanguage(): string {
  return deviceLanguage();
}

function deviceLanguage(): string {
  const language = Intl.DateTimeFormat().resolvedOptions().locale.split("-")[0] ?? "";
  return /^[a-z]{2,3}$/.test(language) ? language : "auto";
}

const markerFillListeners = new Set<(ownerKey: string, fill: VoiceMarkerFill) => void>();

/**
 * Flushed before returning so the outbox can safely forget the recording. A composer showing the
 * draft hears of a filled marker, so its cursor keeps its place in the text that moved.
 */
async function placeDraftText(ownerKey: string, id: string, text: string): Promise<void> {
  await flushComposerDrafts();
  const current = getComposerDraftSnapshot(ownerKey).text;
  const fill = fillVoiceMarker(current, id, text);
  if (fill) {
    setComposerDraftText(ownerKey, fill.text);
    for (const listener of markerFillListeners) listener(ownerKey, fill);
  } else {
    const words = text.trim();
    // A crash after the text landed retries this; the same words must not appear twice.
    if (!words || current.includes(words)) return;
    setComposerDraftText(ownerKey, current.trim() ? `${current.trimEnd()}\n\n${words}` : words);
  }
  await flushComposerDrafts();
}

/** Calls back when a recording's words took the place of its marker in this draft. */
export function subscribeVoiceMarkerFills(
  listener: (ownerKey: string, fill: VoiceMarkerFill) => void,
): () => void {
  markerFillListeners.add(listener);
  return () => void markerFillListeners.delete(listener);
}

/** Opened per read: the recorder keeps growing the file, and a handle may cache its size. */
async function readRecordedBytes(uri: string, offset: number, maxBytes: number) {
  const handle = new File(uri).open(FileMode.ReadOnly);
  try {
    handle.offset = offset;
    return await handle.readBytes(maxBytes);
  } finally {
    handle.close();
  }
}

export type VoiceThreadStart = { readonly id: string; readonly placeholder: string };

const threadStartListeners = new Set<(key: string, start: VoiceThreadStart) => void>();

/** A freshly started app may poll before the outbox has been read back from disk. */
async function findHeldMessage(held: VoiceHeldMessage) {
  if (!(await threadOutboxManager.load())) throw new Error("The thread outbox is unreadable.");
  const queues = appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
  return Object.values(queues)
    .flat()
    .find((message) => message.messageId === held.messageId);
}

/** "auto" as in the composer: an agent that finished meanwhile gets a new turn, not an error. */
const steerDispatchMode = (steers: boolean) => (steers ? "auto" : "queue");

/** One client per environment, renewed when its URL changes (a reconnect can move the relay). */
function clientFor(environmentId: string | undefined): VoiceClient | null {
  const id = environmentId ?? legacyEnvironmentId;
  if (id === null) return null;
  const url = servers.get(id);
  if (url === undefined) return null;
  const cached = clients.get(id);
  if (cached?.url === url) return cached.voiceClient;
  const client = createVoiceServerClient({ url, environmentId: id });
  clients.set(id, { url, voiceClient: client });
  return client;
}

const voiceLivePreview = new VoiceLivePreview({
  // The preview streams to the service that will get the finished recording; the cloud makes none.
  getClient: () => {
    const environmentId = voiceOutbox
      .getSnapshot()
      .find((item) => item.phase === "recording")?.environmentId;
    return environmentId === CLOUD_VOICE_ID ? null : clientFor(environmentId);
  },
  readAudio: readRecordedBytes,
});

export const voiceOutbox = new VoiceOutbox({
  store: voiceOutboxFileStore,
  getClient: clientFor,
  renewAccess: async (environmentId) => {
    if (environmentId === CLOUD_VOICE_ID) return renewCloudAccess({ force: true });
    const id = environmentId ?? legacyEnvironmentId;
    if (id !== null) await lookUpVoiceAccess(EnvironmentId.make(id));
  },
  placeDraft: placeDraftText,
  submitDraft: (ownerKey) => {
    for (const listener of draftSubmitListeners) listener(ownerKey);
  },
  startThread: (ownerKey, id, previewText) => {
    const start = voiceThreadStartOf({ id, previewText });
    for (const listener of threadStartListeners) listener(ownerKey, start);
  },
  heldMessages: {
    release: async (held, text) => {
      const message = await findHeldMessage(held);
      if (!message) return false;
      const { awaitingVoiceId, ...rest } = message;
      return awaitingVoiceId === undefined || updateThreadOutboxMessage({ ...rest, text });
    },
    remove: async (held) => {
      const message = await findHeldMessage(held);
      if (message) await removeThreadOutboxMessage(message);
    },
    setSteering: async (held, steers) => {
      const message = await findHeldMessage(held);
      if (!message) return false;
      return updateThreadOutboxMessage({ ...message, dispatchMode: steerDispatchMode(steers) });
    },
  },
  live: voiceLivePreview,
  warmThread: (environmentId, threadId) => void warmThreadSession(environmentId, threadId),
  availableEnvironments: () =>
    appAtomRegistry
      .get(connectedEnvironmentIdsAtom)
      .map(String)
      .filter((id) => servers.has(id)),
  // Ids from the recording: a retry after a crash replaces the queued copy instead of adding one.
  sendToThread: (message) =>
    enqueueThreadOutboxMessage({
      environmentId: EnvironmentId.make(message.environmentId),
      threadId: ThreadId.make(message.threadId),
      messageId: MessageId.make(message.id),
      commandId: CommandId.make(`${message.id}:send`),
      text: message.text,
      attachments: [],
      dispatchMode: steerDispatchMode(message.steers),
      createdAt: new Date().toISOString(),
    }),
  newId: () => `voice-${uuidv4()}`,
  language: deviceLanguage,
  speaker: currentMessageAuthorName,
  now: Date.now,
  awayMsSince: appAwayMsSince,
  reportOutcome: reportVoiceOutcome,
});

function applyServers(next: VoiceServers): void {
  servers = next;
  for (const listener of serverListeners) listener();
  voiceOutbox.resumeUploads();
}

/** Every environment that offers a voice service right now, by id. */
export const getVoiceServers = (): VoiceServers => servers;

export const hasVoiceServer = (): boolean => servers.size > 0;

export function subscribeVoiceServers(listener: () => void): () => void {
  serverListeners.add(listener);
  return () => void serverListeners.delete(listener);
}

export const useVoiceServers = () => useSyncExternalStore(subscribeVoiceServers, getVoiceServers);

/** Where a recording for this environment's thread goes now; see pickVoiceEnvironment. */
export function chooseVoiceEnvironment(threadEnvironmentId: string | null): string | null {
  return pickVoiceEnvironment(
    servers,
    threadEnvironmentId,
    appAtomRegistry.get(connectedEnvironmentIdsAtom).map(String),
  );
}

export const useVoiceOutboxItems = () =>
  useSyncExternalStore(voiceOutbox.subscribe, voiceOutbox.getSnapshot);

/** Only the status of this recording renders again when its progress moves. */
export const useVoiceProgress = (id: string) =>
  useSyncExternalStore(voiceOutbox.subscribeProgress, () => voiceOutbox.getProgress(id));

/** A primitive snapshot, so a chat row only renders again when its own status changes. */
export const useThreadVoiceStatus = (threadKey: string) =>
  useSyncExternalStore(voiceOutbox.subscribe, () =>
    threadVoiceStatus(voiceOutbox.getSnapshot(), threadKey),
  );

export const useVoiceLiveText = () =>
  useSyncExternalStore(voiceLivePreview.subscribe, voiceLivePreview.getText);

/** Calls back when a voice message of this composer has landed in its draft and should go out. */
export function useVoiceDraftSubmit(ownerKey: string, onSubmit: () => void): void {
  const submit = useEffectEvent(onSubmit);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the outbox, which lives outside React
  useEffect(() => {
    const listener = (key: string) => {
      if (key === ownerKey) submit();
    };
    draftSubmitListeners.add(listener);
    return () => void draftSubmitListeners.delete(listener);
  }, [ownerKey]);
}

/** Calls back when a recording in this new chat was sent, while it is still being transcribed. */
export function useVoiceThreadStart(
  ownerKey: string | null,
  onStart: (start: VoiceThreadStart) => void,
): void {
  const startThread = useEffectEvent(onStart);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the outbox, which lives outside React
  useEffect(() => {
    const listener = (key: string, start: VoiceThreadStart) => {
      if (key === ownerKey) startThread(start);
    };
    threadStartListeners.add(listener);
    return () => void threadStartListeners.delete(listener);
  }, [ownerKey]);
}

const previewOf = (id: string) =>
  voiceOutbox.getSnapshot().find((item) => item.id === id)?.previewText;

/**
 * What a waiting message shows until its words are in: the typed text with each recording's
 * marker where its words will land, or the stand-in label when it is only recordings.
 */
function heldVoiceText(source: string): string {
  if (!removeVoiceMarkers(source).trim()) {
    const previews = collectVoiceMarkers(source)
      .map((marker) => voicePreviewText(previewOf(marker.id)))
      .filter(Boolean);
    return previews.join("\n\n") || VOICE_MESSAGE_LABEL;
  }
  return voiceMarkersForDisplay(source);
}

/**
 * False when the transcript won the race: the draft then sends itself as usual. The typed text
 * may hold the recordings' markers; the message keeps their places and shows them until filled.
 */
export function holdVoiceThreadMessage(
  voiceId: string,
  draftKey: string,
  typedText: string,
  message: QueuedThreadMessage,
  earlierIds: ReadonlyArray<string> = [],
): Promise<boolean> {
  const source = withVoiceMarkers(typedText, [...earlierIds, voiceId], previewOf);
  const held = {
    environmentId: String(message.environmentId),
    threadId: String(message.threadId),
    messageId: String(message.messageId),
    draftKey,
    sendsAlone: removeVoiceMarkers(source).trim().length > 0 || message.attachments.length > 0,
    steers: message.dispatchMode === "auto",
  };
  return voiceOutbox.holdThreadMessage(
    voiceId,
    held,
    scopedThreadKey(message.environmentId, message.threadId),
    source,
    () => enqueueThreadOutboxMessage({ ...message, text: heldVoiceText(source) }),
    earlierIds,
  );
}

/** Switches a sent recording between steering the agent and queueing behind it. */
export const setVoiceSteering = (item: VoiceOutboxItem, steers: boolean): Promise<void> =>
  voiceOutbox.setSteering(item.id, steers);

/** False once the recording's words have landed where they belong, or it was given up. */
export const hasVoiceItem = (id: string) =>
  voiceOutbox.getSnapshot().some((item) => item.id === id);

export const hasPendingVoice = (draftKey: string) =>
  voiceOutbox.pendingDraftItemIds(draftKey).length > 0;

/** Whether dictations into this draft are still on their way: sending then waits for them. */
export const usePendingVoice = (draftKey: string) =>
  useSyncExternalStore(voiceOutbox.subscribe, () =>
    voiceOutbox.getSnapshot().some((item) => isPendingDraftItem(item, draftKey)),
  );

/**
 * A message sent while dictations are still transcribing waits for all their words, in the order
 * spoken. One alone the service sends when it can carry all of it (`serviceMaySend`); several,
 * each on its own host, are held and sent by the phone. False when nothing was left to send.
 */
export async function enqueueWithPendingVoice(
  draftKey: string,
  message: QueuedThreadMessage,
  options: { readonly serviceMaySend?: boolean } = {},
): Promise<boolean> {
  // An earlier dictation landing in the draft meanwhile is read again with the draft.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const typed = attempt === 0 ? message.text : getComposerDraftSnapshot(draftKey).text.trim();
    const pending = voiceOutbox.pendingDraftItemIds(draftKey);
    if (pending.length < 2) {
      return enqueueWithOnePendingVoice(draftKey, { ...message, text: typed }, options);
    }
    const voiceId = pending.at(-1)!;
    const held = { ...message, awaitingVoiceId: voiceId };
    if (await holdVoiceThreadMessage(voiceId, draftKey, typed, held, pending.slice(0, -1))) {
      return true;
    }
  }
  return enqueueDraftText(draftKey, message);
}

/** The draft as it goes out now, unless nothing is left of it. */
async function enqueueDraftText(draftKey: string, message: QueuedThreadMessage): Promise<boolean> {
  const text = draftTextToSend(draftKey);
  if (!text && message.attachments.length === 0) return false;
  await enqueueThreadOutboxMessage({ ...message, text });
  return true;
}

/** The draft as it goes out now: markers of recordings that did not make it are taken out. */
const draftTextToSend = (draftKey: string) =>
  removeVoiceMarkers(getComposerDraftSnapshot(draftKey).text).trim();

async function enqueueWithOnePendingVoice(
  draftKey: string,
  message: QueuedThreadMessage,
  options: { readonly serviceMaySend?: boolean },
): Promise<boolean> {
  const voiceId = voiceOutbox.pendingDraftItemIds(draftKey).at(-1) ?? null;
  if (voiceId === null) {
    // A message of only dictations whose words reached the draft after it was built.
    const built = removeVoiceMarkers(message.text).trim();
    const text = built || draftTextToSend(draftKey);
    if (!text && message.attachments.length === 0) return false;
    await enqueueThreadOutboxMessage({ ...message, text });
    return true;
  }
  const typed = removeVoiceMarkers(message.text, new Set([voiceId])).trim();
  if (
    options.serviceMaySend &&
    message.attachments.length === 0 &&
    // The service puts the words after the text; words due in the middle are placed here.
    endsWithMarkerOrHasNone(typed, voiceId) &&
    // Only the service of the thread's own environment can send into it.
    (voiceOutbox.getSnapshot().find((item) => item.id === voiceId)?.environmentId ??
      legacyEnvironmentId) === String(message.environmentId) &&
    (await voiceOutbox.sendThroughService(voiceId, {
      ownerKey: scopedThreadKey(message.environmentId, message.threadId),
      threadId: String(message.threadId),
      prefixText: removeVoiceMarkers(typed).trim(),
      steers: message.dispatchMode === "auto",
    }))
  ) {
    return true;
  }
  const held = { ...message, awaitingVoiceId: voiceId };
  if (await holdVoiceThreadMessage(voiceId, draftKey, typed, held)) return true;
  // The transcript just landed in the draft, next to what the message was built from.
  return enqueueDraftText(draftKey, message);
}

const endsWithMarkerOrHasNone = (text: string, id: string) =>
  !hasVoiceMarker(text, id) || collectVoiceMarkers(text).at(-1)?.end === text.length;

const voiceAccessCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:voice:access",
  tag: WS_METHODS.voiceAccess,
});

const warmThreadSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:thread:warm-session",
  tag: WS_METHODS.threadWarmSession,
});

/** Only saves the message time; a server without it or out of reach starts the session on send. */
async function warmThreadSession(environmentId: string, threadId: string): Promise<void> {
  await runAtomCommand(
    appAtomRegistry,
    warmThreadSessionCommand,
    {
      environmentId: EnvironmentId.make(environmentId),
      input: { threadId: ThreadId.make(threadId) },
    },
    { reportFailure: false, reportDefect: false, background: true },
  );
}

async function askForVoiceAccess(environmentId: EnvironmentId): Promise<VoiceAccessAnswer> {
  const result = await runAtomCommand(
    appAtomRegistry,
    voiceAccessCommand,
    { environmentId, input: {} },
    { reportFailure: false, reportDefect: false, background: true },
  );
  if (result._tag !== "Success") return "unknown";
  if (result.value.relativeUrl === null) return { url: null };
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  return Option.isNone(connection)
    ? "unknown"
    : { url: resolveAssetUrl(connection.value.httpBaseUrl, result.value.relativeUrl) };
}

/** One change at a time: two environments answering together must not drop each other. */
let serverWrites: Promise<unknown> = Promise.resolve();

/** Saved first: the background upload and a later cold start read what was found here. */
function lookUpVoiceAccess(environmentId: EnvironmentId): Promise<void> {
  const write = serverWrites.then(async () => {
    const answer = await askForVoiceAccess(environmentId);
    const next = updateVoiceServers(servers, String(environmentId), answer);
    if (next === servers) return;
    await writeVoiceServers(next, servers, legacyEnvironmentId);
    applyServers(next);
  });
  serverWrites = write.catch(() => {});
  // A host in reach is the chance to get or renew the token for the cloud.
  return write.then(() => renewCloudAccess({ force: false }));
}

/** Renewed this long before it ends, so weeks away from every host never leave the phone without it. */
const CLOUD_RENEW_BEFORE_MS = 30 * 86_400_000;
let cloudExpiresAt: number | null = null;
let cloudRenewal: Promise<void> | null = null;

/**
 * The cloud transcribes without a host, with a token a connected host asks gils-voice for. Asked
 * once it is missing or ends within a month, or at once when the cloud refused it (`force`).
 */
function renewCloudAccess(options: { readonly force: boolean }): Promise<void> {
  if (cloudRenewal) return cloudRenewal;
  if (
    !options.force &&
    servers.has(CLOUD_VOICE_ID) &&
    cloudExpiresAt !== null &&
    cloudExpiresAt - Date.now() > CLOUD_RENEW_BEFORE_MS
  ) {
    return Promise.resolve();
  }
  const hosts = appAtomRegistry
    .get(connectedEnvironmentIdsAtom)
    .map((id) => servers.get(String(id)))
    .filter((url): url is string => url !== undefined);
  if (hosts.length === 0) return Promise.resolve();
  cloudRenewal = (async () => {
    for (const hostUrl of hosts) {
      const grant = await requestCloudAccess(hostUrl, currentMessageAuthorName() ?? "").catch(
        () => null,
      );
      if (!grant) continue;
      const write = serverWrites.then(async () => {
        const next = new Map(servers).set(CLOUD_VOICE_ID, grant.url);
        await writeVoiceServers(next, servers, legacyEnvironmentId);
        await writeCloudExpiry(grant.expiresAt);
        cloudExpiresAt = grant.expiresAt;
        applyServers(next);
      });
      serverWrites = write.catch(() => {});
      await write;
      return;
    }
  })().finally(() => {
    cloudRenewal = null;
  });
  return cloudRenewal;
}

// A voice URL lasts a day; renewing well before keeps an offline stretch from outliving it.
const VOICE_ACCESS_RENEW_MS = 4 * 60 * 60_000;

/**
 * Each (re)connect renews the URL, which also follows a relay address that changed meanwhile.
 * A connection that stays up renews it every few hours, and coming back to the foreground
 * renews one older than that. A URL the server refuses is renewed by the outbox right away.
 */
function watchVoiceAccess(): void {
  let connected = new Set<EnvironmentId>();
  const renewedAt = new Map<EnvironmentId, number>();
  const renew = (environmentId: EnvironmentId) => {
    renewedAt.set(environmentId, Date.now());
    lookUpVoiceAccess(environmentId).catch((error: unknown) =>
      console.warn("[voice] looking up the voice service failed", error),
    );
  };
  const renewStale = () => {
    for (const environmentId of connected) {
      if (Date.now() - (renewedAt.get(environmentId) ?? 0) >= VOICE_ACCESS_RENEW_MS) {
        renew(environmentId);
      }
    }
  };
  appAtomRegistry.subscribe(
    connectedEnvironmentIdsAtom,
    (environmentIds) => {
      for (const environmentId of environmentIds) {
        if (!connected.has(environmentId)) renew(environmentId);
      }
      connected = new Set(environmentIds);
    },
    { immediate: true },
  );
  setInterval(renewStale, VOICE_ACCESS_RENEW_MS / 4);
  AppState.addEventListener("change", (state) => {
    if (state === "active") renewStale();
  });
}

/** Android only starts the service from the foreground, so a refused start is retried there. */
function syncVoiceDelivery(force: boolean): void {
  const notice = voiceDeliveryNotice(voiceOutbox.getSnapshot());
  const key = notice ? `${notice.title}\n${notice.text}` : null;
  if (!force && key === deliveryKey) return;
  deliveryKey = key;
  showVoiceDelivery(notice);
}

/** Runs at launch, not with the first composer: waiting recordings must not depend on navigation. */
export function startVoiceOutbox(): void {
  if (started || !voiceUploadSupported) return;
  started = true;
  voiceOutbox.setForeground(AppState.currentState === "active");
  voiceOutbox.subscribe(() => {
    syncVoiceDelivery(false);
    publishFailedVoiceMarkers(
      voiceOutbox
        .getSnapshot()
        .filter((item) => item.phase === "failed")
        .map((item) => item.id),
    );
  });
  AppState.addEventListener("change", (state) => {
    voiceOutbox.setForeground(state === "active");
    if (state === "active") syncVoiceDelivery(true);
  });
  void readVoiceServers()
    .then(async (stored) => {
      legacyEnvironmentId = stored.legacyEnvironmentId;
      cloudExpiresAt = await readCloudExpiry();
      // Written whole once: endpoint files of a migrated list do not exist yet.
      await writeVoiceServers(stored.servers, new Map(), legacyEnvironmentId);
      applyServers(stored.servers);
    })
    .catch((error: unknown) => console.warn("[voice] reading the voice services failed", error))
    .then(() => {
      watchVoiceAccess();
      return voiceOutbox.recover();
    });
}
