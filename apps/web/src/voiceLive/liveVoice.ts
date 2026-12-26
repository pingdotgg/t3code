import { getEnvironmentVoiceLiveUrl } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  VOICE_LIVE_OUTPUT_SAMPLE_RATE,
  VoiceLiveEvent,
  type VoiceLiveCommand,
} from "@t3tools/contracts/voiceLive";
import { encodeSpeechPcm16, speechPcm16ToFloat32 } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { type M, getMessages, mSource, msg } from "gt-react";

import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { chooseRecordingMicrophone } from "../speech/browserMicrophones";
import workletUrl from "../speech/pcmWorklet.ts?worker&url";
import { requestMicrophone } from "../speech/requestMicrophone";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";

export type LiveVoicePhase =
  | "connecting"
  | "listening"
  | "hearing"
  | "thinking"
  | "speaking"
  | "working"
  | "error";

export type LiveVoiceSnapshot = {
  readonly phase: LiveVoicePhase;
  /** The reply being spoken, as it streams; cleared when the next reply starts. */
  readonly caption: string;
  readonly task: string | null;
  readonly error: string | null;
  /** Bytes received while a first start downloads the voice model. */
  readonly download: { readonly downloaded: number; readonly total: number } | null;
};

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(VoiceLiveEvent));

// Energy turn detection: speech after two loud frames, end of turn after 700 ms of quiet.
// The reply plays through the speakers, so the bar to talk over it sits higher.
const SPEECH_RMS = 0.02;
const SPEECH_RMS_WHILE_SPEAKING = 0.06;
const SPEECH_START_FRAMES = 2;
const TURN_END_FRAMES = 7;
const PRE_ROLL_FRAMES = 3;

function rms(frame: Float32Array): number {
  let sum = 0;
  for (const sample of frame) sum += sample * sample;
  return Math.sqrt(sum / frame.length);
}

// The same scale as dictation's meter, so a normal voice sits around the middle.
const meterLevel = (frame: Float32Array) => Math.min(1, rms(frame) * 4);

type LiveVoiceHooks = {
  readonly onChange: () => void;
  readonly onLevel: (level: number) => void;
  /** The home screen sends this as a new chat, which voice then follows. */
  readonly onStartThread: (task: string) => void;
};

class LiveVoiceSession {
  private readonly hooks: LiveVoiceHooks;
  private focused: ThreadId | null;
  private readonly levelTimers = new Set<ReturnType<typeof setTimeout>>();
  private socket: WebSocket | null = null;
  private stream: MediaStream | null = null;
  private input: AudioContext | null = null;
  private output: AudioContext | null = null;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private playUntil = 0;
  private ready = false;
  private talking = false;
  private awaitingReply = false;
  private replyOpen = false;
  private loudFrames = 0;
  private quietFrames = 0;
  private preRoll: Float32Array[] = [];
  private stopped = false;
  private m: M = mSource;
  snapshot: LiveVoiceSnapshot;

  constructor(threadId: ThreadId | null, hooks: LiveVoiceHooks) {
    this.hooks = hooks;
    this.focused = threadId;
    this.snapshot = {
      phase: "connecting",
      caption: "",
      task: null,
      error: null,
      download: null,
    };
  }

  async start(prepared: PreparedConnection): Promise<void> {
    this.m = await getMessages().catch(() => mSource);
    try {
      const url = await runEnvironmentSpeech(getEnvironmentVoiceLiveUrl(prepared));
      if (this.stopped) return;
      this.stream = await requestMicrophone(await chooseRecordingMicrophone());
      if (this.stopped) return this.stop();
      this.output = new AudioContext({ sampleRate: VOICE_LIVE_OUTPUT_SAMPLE_RATE });
      this.input = new AudioContext();
      // Dictation's capture worklet: 100 ms chunks resampled to 16 kHz, plus level readings.
      await this.input.audioWorklet.addModule(workletUrl);
      if (this.stopped) return this.stop();
      const capture = new AudioWorkletNode(this.input, "t3-pcm-capture", { channelCount: 1 });
      capture.port.onmessage = ({ data }: MessageEvent<Float32Array | number | "stopped">) => {
        if (data instanceof Float32Array) this.handleFrame(data);
        // While a reply plays, the orb follows the reply instead.
        else if (typeof data === "number" && this.sources.size === 0) this.hooks.onLevel(data);
      };
      this.input.createMediaStreamSource(this.stream).connect(capture);
      // The processor emits silence, keeping the graph running without playing the microphone.
      capture.connect(this.input.destination);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      capture.port.postMessage("start");
      await this.input.resume();
      this.connect(url);
    } catch (error) {
      this.fail(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? this.m(msg("Allow microphone access to use live voice."))
          : this.m(msg("Could not start live voice.")),
      );
    }
  }

  stop(): void {
    this.stopped = true;
    this.socket?.close();
    this.socket = null;
    this.stopPlayback();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    void this.input?.close();
    void this.output?.close();
    this.input = null;
    this.output = null;
  }

  private connect(url: string): void {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.addEventListener("open", () => this.send({ type: "start", threadId: this.focused }));
    socket.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) => {
      if (typeof event.data === "string") this.handleEvent(event.data);
      else this.play(event.data);
    });
    socket.addEventListener("close", () => {
      if (!this.stopped) this.fail(this.m(msg("Live voice disconnected.")));
    });
  }

  focus(threadId: ThreadId | null): void {
    if (threadId === this.focused) return;
    this.focused = threadId;
    this.send({ type: "focus", threadId });
  }

  private send(command: VoiceLiveCommand | Uint8Array<ArrayBuffer>): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(command instanceof Uint8Array ? command : JSON.stringify(command));
  }

  private handleEvent(data: string): void {
    let event: VoiceLiveEvent;
    try {
      event = decodeEvent(data);
    } catch {
      return this.fail(this.m(msg("Live voice sent an invalid response.")));
    }
    switch (event.type) {
      case "preparing":
        this.snapshot = { ...this.snapshot, download: { ...event } };
        break;
      case "ready":
        this.ready = true;
        this.snapshot = { ...this.snapshot, download: null };
        break;
      case "say":
        if (!this.replyOpen) {
          this.replyOpen = true;
          this.update({ caption: "" });
        }
        this.update({ caption: this.snapshot.caption + event.delta });
        return;
      case "reply-done":
        this.replyOpen = false;
        this.awaitingReply = false;
        break;
      case "task":
        this.update({ task: event.status === "working" ? event.task : null });
        return;
      case "start-thread":
        return this.hooks.onStartThread(event.task);
      case "error":
        return this.fail(event.message);
    }
    this.publish();
  }

  private handleFrame(frame: Float32Array): void {
    if (!this.ready || this.stopped) return;
    const loud = rms(frame) >= (this.sources.size > 0 ? SPEECH_RMS_WHILE_SPEAKING : SPEECH_RMS);
    if (!this.talking) {
      this.preRoll = [...this.preRoll, frame].slice(-PRE_ROLL_FRAMES);
      this.loudFrames = loud ? this.loudFrames + 1 : 0;
      if (this.loudFrames < SPEECH_START_FRAMES) return;
      if (this.sources.size > 0 || this.awaitingReply) {
        this.stopPlayback();
        this.replyOpen = false;
        this.awaitingReply = false;
        this.send({ type: "interrupt" });
      }
      this.talking = true;
      this.quietFrames = 0;
      for (const buffered of this.preRoll) this.send(encodeSpeechPcm16(buffered));
      this.preRoll = [];
      this.update({ caption: "" });
      return;
    }
    this.send(encodeSpeechPcm16(frame));
    this.quietFrames = loud ? 0 : this.quietFrames + 1;
    if (this.quietFrames < TURN_END_FRAMES) return;
    this.talking = false;
    this.loudFrames = 0;
    this.awaitingReply = true;
    this.send({ type: "commit" });
    this.publish();
  }

  private play(data: ArrayBuffer): void {
    const output = this.output;
    if (!output || this.stopped || this.talking) return;
    const pcm = new Float32Array(speechPcm16ToFloat32(new Uint8Array(data)).buffer);
    if (pcm.length === 0) return;
    const buffer = output.createBuffer(1, pcm.length, VOICE_LIVE_OUTPUT_SAMPLE_RATE);
    buffer.copyToChannel(pcm, 0);
    const source = output.createBufferSource();
    source.buffer = buffer;
    source.connect(output.destination);
    const startAt = Math.max(output.currentTime, this.playUntil);
    source.start(startAt);
    this.playUntil = startAt + buffer.duration;
    const level = meterLevel(pcm);
    const timer = setTimeout(
      () => {
        this.levelTimers.delete(timer);
        this.hooks.onLevel(level);
      },
      (startAt - output.currentTime) * 1000,
    );
    this.levelTimers.add(timer);
    const wasSilent = this.sources.size === 0;
    this.sources.add(source);
    source.addEventListener("ended", () => {
      this.sources.delete(source);
      if (this.sources.size > 0) return;
      this.hooks.onLevel(0);
      this.publish();
    });
    if (wasSilent) this.publish();
  }

  private stopPlayback(): void {
    for (const source of this.sources) source.stop();
    this.sources.clear();
    for (const timer of this.levelTimers) clearTimeout(timer);
    this.levelTimers.clear();
    this.playUntil = 0;
    this.hooks.onLevel(0);
  }

  private fail(message: string): void {
    if (this.stopped) return;
    this.stop();
    this.snapshot = { ...this.snapshot, phase: "error", error: message, task: null };
    this.hooks.onChange();
  }

  private update(patch: Partial<Pick<LiveVoiceSnapshot, "caption" | "task">>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.publish();
  }

  private publish(): void {
    if (this.snapshot.phase === "error") return;
    const phase: LiveVoicePhase = !this.ready
      ? "connecting"
      : this.talking
        ? "hearing"
        : this.sources.size > 0
          ? "speaking"
          : this.snapshot.task !== null
            ? "working"
            : this.awaitingReply
              ? "thinking"
              : "listening";
    this.snapshot = { ...this.snapshot, phase };
    this.hooks.onChange();
  }
}

/** One live voice conversation at a time, app-wide, like read aloud. */
function createLiveVoiceController() {
  let session: LiveVoiceSession | null = null;
  let snapshot: LiveVoiceSnapshot | null = null;
  const listeners = new Set<() => void>();
  // Voice levels arrive 20 times a second, so they skip React and go straight to the orb.
  const levelListeners = new Set<(level: number) => void>();
  let environmentId: EnvironmentId | null = null;
  let draftSender: ((text: string) => void) | null = null;
  const notify = () => {
    snapshot = session?.snapshot ?? null;
    for (const listener of listeners) listener();
  };
  const stop = () => {
    session?.stop();
    session = null;
    notify();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    subscribeLevel: (listener: (level: number) => void) => {
      levelListeners.add(listener);
      return () => {
        levelListeners.delete(listener);
      };
    },
    /** `threadId` is the chat on screen, or null on the home screen. */
    start: (
      prepared: PreparedConnection,
      environment: EnvironmentId,
      threadId: ThreadId | null,
    ) => {
      stop();
      environmentId = environment;
      const next = new LiveVoiceSession(threadId, {
        onChange: () => {
          if (session === next) notify();
        },
        onLevel: (level) => {
          if (session !== next) return;
          for (const listener of levelListeners) listener(level);
        },
        onStartThread: (task) => {
          if (session === next) draftSender?.(task);
        },
      });
      session = next;
      notify();
      void next.start(prepared);
    },
    /** The chat on screen; one on another environment is out of this conversation's reach. */
    focus: (environment: EnvironmentId, threadId: ThreadId | null) => {
      session?.focus(environment === environmentId ? threadId : null);
    },
    /** The home composer on screen, which sends what voice asks for as a new chat. */
    registerDraftSender: (send: (text: string) => void) => {
      draftSender = send;
      return () => {
        if (draftSender === send) draftSender = null;
      };
    },
    stop,
  };
}

export const liveVoiceController = createLiveVoiceController();
