import type {
  ProjectId,
  VoiceBridgeSessionEvent,
  VoiceBridgeSnapshot,
  VoiceLiveSessionId,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type {
  VoiceLiveBridgeTransport,
  VoiceLiveFrontend,
  VoiceLiveFrontendEvent,
  VoiceLiveFrontendState,
  VoiceLiveMediaTrack,
  VoiceLiveRtcDataChannel,
  VoiceLiveRtcPeerConnection,
} from "./frontend.ts";
import { GptLiveProtocol, VoiceTurnAccumulator } from "./protocol.ts";

const START_TIMEOUT_MS = 15_000;
const CLOSE_GRACE_MS = 3_000;

export interface GptLiveFrontendOptions {
  readonly transport: VoiceLiveBridgeTransport;
  readonly createPeerConnection: () => VoiceLiveRtcPeerConnection;
  readonly audioTrack?: VoiceLiveMediaTrack;
  readonly startTimeoutMs?: number;
  readonly closeGraceMs?: number;
}

export const defaultPeerConnectionFactory = (): VoiceLiveRtcPeerConnection =>
  new RTCPeerConnection() as unknown as VoiceLiveRtcPeerConnection;

const parseJsonEvent = (data: unknown): unknown => {
  if (typeof data !== "string") return undefined;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return undefined;
  }
};

export function createGptLiveFrontend(options: GptLiveFrontendOptions): VoiceLiveFrontend {
  const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  const closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS;
  const protocol = new GptLiveProtocol();
  const turns = new VoiceTurnAccumulator();
  const listeners = new Set<(event: VoiceLiveFrontendEvent) => void>();

  let state: VoiceLiveFrontendState = "idle";
  let sessionId: VoiceLiveSessionId | undefined;
  let peerConnection: VoiceLiveRtcPeerConnection | undefined;
  let dataChannel: VoiceLiveRtcDataChannel | undefined;
  let lastHandbackRevision = 0;
  let muted = false;
  let closedByServer = false;
  let closeRequested = false;
  let closePromise: Promise<void> | undefined;
  let resolveStarted: (() => void) | undefined;
  let rejectStarted: ((error: Error) => void) | undefined;
  let resolveClosed: (() => void) | undefined;

  const emit = (event: VoiceLiveFrontendEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  const setState = (next: VoiceLiveFrontendState) => {
    if (state === next) return;
    state = next;
    emit({ type: "state", state: next });
  };

  const sendEvent = (event: Readonly<Record<string, unknown>>): boolean => {
    if (dataChannel === undefined || state === "closed" || state === "error") return false;
    dataChannel.send(JSON.stringify(event));
    return true;
  };

  const cleanupTransport = () => {
    const channel = dataChannel;
    const pc = peerConnection;
    dataChannel = undefined;
    peerConnection = undefined;
    try {
      channel?.close();
    } catch {
      // Best-effort cleanup on shutdown.
    }
    try {
      pc?.close();
    } catch {
      // Best-effort cleanup on shutdown.
    }
    try {
      options.audioTrack?.stop();
    } catch {
      // Best-effort cleanup on shutdown.
    }
  };

  const runToolCall = async (
    responseKey: string,
    callId: string,
    name: string,
    argumentsJson: string,
  ) => {
    const activeSessionId = sessionId;
    if (activeSessionId === undefined) return;
    emit({ type: "tool_started", callId, name });
    let outputJson: string;
    let snapshot: VoiceBridgeSnapshot | undefined;
    try {
      const result = await options.transport.executeTool({
        sessionId: activeSessionId,
        callId,
        name,
        argumentsJson,
      });
      outputJson = result.outputJson;
      snapshot = result.snapshot;
    } catch (error) {
      // Keep raw transport diagnostics local to the UI; send only a safe fixed error to OpenAI.
      const localMessage =
        error instanceof Error ? error.message : "Voice bridge tool execution failed.";
      emit({ type: "error", message: localMessage });
      outputJson = JSON.stringify({
        ok: false,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing JSON tool output sent to GPT-Live
        error: "Tool execution failed on the T3 server.",
      });
    }
    if (snapshot !== undefined) {
      emit({ type: "tool_finished", callId, name, snapshot });
    }
    if (state !== "live") return;
    const followups = protocol.handleCallFinished(responseKey, callId, outputJson);
    for (const action of followups) {
      if (action.type === "send") {
        sendEvent(action.event);
      }
    }
  };

  const handleDataChannelMessage = (rawData: unknown) => {
    const parsed = parseJsonEvent(rawData);
    if (parsed === undefined) return;
    const actions = protocol.handleServerEvent(parsed);
    for (const action of actions) {
      switch (action.type) {
        case "started": {
          setState("live");
          const done = resolveStarted;
          resolveStarted = undefined;
          rejectStarted = undefined;
          done?.();
          break;
        }
        case "transcript": {
          const turn = turns.append(action.speaker, action.delta);
          if (turn !== undefined) {
            emit({
              type: "transcript",
              speaker: turn.speaker,
              text: turn.text,
              isNew: turn.isNew,
            });
          }
          break;
        }
        case "execute":
          turns.reset();
          void runToolCall(action.responseKey, action.callId, action.name, action.argumentsJson);
          break;
        case "send":
          sendEvent(action.event);
          break;
        case "closed": {
          closedByServer = true;
          const done = resolveClosed;
          resolveClosed = undefined;
          done?.();
          if (state !== "closing" && state !== "closed") {
            void close(action.reason);
          }
          break;
        }
        case "error":
          emit({ type: "error", message: action.message });
          if (rejectStarted !== undefined) {
            const failStart = rejectStarted;
            resolveStarted = undefined;
            rejectStarted = undefined;
            failStart(new Error(action.message));
          }
          break;
      }
    }
  };

  const close = (reason = "user_ended"): Promise<void> => {
    closeRequested = true;
    if (closePromise !== undefined) return closePromise;
    closePromise = (async () => {
      if (rejectStarted !== undefined) {
        const cancelStart = rejectStarted;
        resolveStarted = undefined;
        rejectStarted = undefined;
        cancelStart(new Error("Voice session closed before connecting."));
      }
      if (state === "closed" || state === "idle") {
        cleanupTransport();
        setState("closed");
        return;
      }
      setState("closing");
      if (!closedByServer && dataChannel !== undefined) {
        const closedWait = new Promise<void>((resolve) => {
          resolveClosed = resolve;
        });
        try {
          dataChannel.send(JSON.stringify(protocol.buildCloseEvent()));
        } catch {
          resolveClosed?.();
        }
        await Effect.runPromise(
          Effect.promise(() => closedWait).pipe(
            Effect.timeoutOption(Duration.millis(closeGraceMs)),
          ),
        );
      }
      cleanupTransport();
      const activeSessionId = sessionId;
      sessionId = undefined;
      if (activeSessionId !== undefined) {
        try {
          await options.transport.closeSession({ sessionId: activeSessionId, reason });
        } catch {
          // Session cleanup on server is best-effort during local teardown.
        }
      }
      setState("closed");
    })();
    return closePromise;
  };

  const start = async (startOptions?: {
    readonly activeProjectId?: ProjectId | null;
    readonly voice?: string;
    readonly liveModel?: string;
    readonly backendModel?: string;
  }) => {
    if (state !== "idle") {
      throw new Error("Voice session was already started.");
    }
    setState("connecting");
    const pc = options.createPeerConnection();
    peerConnection = pc;

    if (options.audioTrack !== undefined) {
      options.audioTrack.enabled = !muted;
      pc.addTrack(options.audioTrack);
    }

    pc.ontrack = (event) => {
      emit({ type: "remote_track", track: event.track });
    };
    pc.onconnectionstatechange = () => {
      if (
        (pc.connectionState === "failed" || pc.connectionState === "closed") &&
        state === "live" &&
        !closeRequested
      ) {
        // oxlint-disable-next-line t3code/no-untranslated-copy -- low-level WebRTC state error surfaced by frontend adapter
        emit({ type: "error", message: "Voice audio connection dropped." });
        setState("error");
        void close("connection_lost");
      }
    };

    const channel = pc.createDataChannel("oai-events");
    dataChannel = channel;

    const startedWait = new Promise<void>((resolve, reject) => {
      resolveStarted = resolve;
      rejectStarted = reject;
    });

    channel.onmessage = (event) => handleDataChannelMessage(event.data);
    channel.onclose = () => {
      const done = resolveClosed;
      resolveClosed = undefined;
      done?.();
      if (rejectStarted !== undefined) {
        const failStart = rejectStarted;
        resolveStarted = undefined;
        rejectStarted = undefined;
        failStart(new Error("Voice data channel closed before session started."));
      }
    };
    channel.onerror = (event) => {
      const message = event.message ?? "Voice data channel error.";
      emit({ type: "error", message });
      if (rejectStarted !== undefined) {
        const failStart = rejectStarted;
        resolveStarted = undefined;
        rejectStarted = undefined;
        failStart(new Error(message));
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const minted = await options.transport.startSession({
        offerSdp: offer.sdp,
        ...(startOptions?.activeProjectId === undefined
          ? {}
          : { activeProjectId: startOptions.activeProjectId }),
        ...(startOptions?.voice === undefined ? {} : { voice: startOptions.voice }),
        ...(startOptions?.liveModel === undefined ? {} : { liveModel: startOptions.liveModel }),
        ...(startOptions?.backendModel === undefined
          ? {}
          : { backendModel: startOptions.backendModel }),
      });
      sessionId = minted.sessionId;
      if (closeRequested) {
        cleanupTransport();
        return { sessionId: minted.sessionId, snapshot: minted.snapshot };
      }
      emit({ type: "snapshot", snapshot: minted.snapshot });
      await pc.setRemoteDescription({ type: "answer", sdp: minted.answerSdp });

      const started = await Effect.runPromise(
        Effect.promise(() => startedWait).pipe(
          Effect.timeoutOption(Duration.millis(startTimeoutMs)),
        ),
      );
      if (Option.isNone(started)) {
        throw new Error("Timed out waiting for GPT-Live session to start.");
      }

      return { sessionId: minted.sessionId, snapshot: minted.snapshot };
    } catch (error) {
      cleanupTransport();
      if (closeRequested) {
        if (sessionId !== undefined) {
          const id = sessionId;
          sessionId = undefined;
          void options.transport
            .closeSession({ sessionId: id, reason: "user_cancelled" })
            .catch(() => undefined);
        }
        setState("closed");
        throw error;
      }
      const message = error instanceof Error ? error.message : "Could not start voice session.";
      emit({ type: "error", message });
      setState("error");
      if (sessionId !== undefined) {
        const id = sessionId;
        sessionId = undefined;
        void options.transport
          .closeSession({ sessionId: id, reason: "start_failed" })
          .catch(() => undefined);
      }
      throw error;
    }
  };

  const setMuted = (nextMuted: boolean) => {
    muted = nextMuted;
    if (options.audioTrack !== undefined) {
      options.audioTrack.enabled = !nextMuted;
    }
  };

  const handleBridgeEvent = (event: VoiceBridgeSessionEvent) => {
    switch (event.type) {
      case "spoken_update":
        if (event.update.revision <= lastHandbackRevision) return;
        lastHandbackRevision = event.update.revision;
        emit({ type: "handback", update: event.update, snapshot: event.snapshot });
        if (state === "live") {
          if (event.update.silentContext !== undefined) {
            sendEvent(protocol.buildSilentContextEvent(event.update.silentContext));
          }
          sendEvent(protocol.buildSpokenAppendEvent(event.update.spoken));
        }
        break;
      case "context_update":
        emit({ type: "snapshot", snapshot: event.snapshot });
        if (state === "live") {
          sendEvent(protocol.buildSilentContextEvent(event.silentContext));
        }
        break;
      case "session_closed":
        if (state !== "closing" && state !== "closed") {
          void close(event.reason);
        }
        break;
    }
  };

  return {
    kind: "gpt-live",
    start,
    close,
    setMuted,
    handleBridgeEvent,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
