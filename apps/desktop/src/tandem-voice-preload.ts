// The live session's microphone and speaker on Windows. They share a page because Chromium's echo
// cancellation only knows the sound it plays itself.
import { ipcRenderer } from "electron";

import { TANDEM_VOICE_CHANNEL } from "./ipc/channels.ts";
import { SpokenTurn } from "./tandem/SpokenTurn.ts";
import type {
  TandemVoiceFailure,
  TandemVoiceMessage,
  TandemVoiceUpdate,
} from "./tandem/TandemVoiceMessages.ts";

const send = (message: TandemVoiceMessage) => ipcRenderer.send(TANDEM_VOICE_CHANNEL, message);

// Runs on the audio thread, so it is source text. Sends 40 ms at a time.
const COLLECTOR = `registerProcessor("collector", class extends AudioWorkletProcessor {
  piece = new Int16Array(sampleRate / 25);
  filled = 0;
  process([[samples]]) {
    for (const sample of samples ?? []) {
      this.piece[this.filled++] = Math.max(-1, Math.min(1, sample)) * 32767;
      if (this.filled < this.piece.length) continue;
      this.port.postMessage(this.piece.buffer, [this.piece.buffer]);
      this.piece = new Int16Array(sampleRate / 25);
      this.filled = 0;
    }
    return true;
  }
});`;

const failureOf = (cause: unknown): TandemVoiceFailure => {
  const name = cause instanceof DOMException ? cause.name : "";
  if (name === "NotAllowedError") return "blocked";
  return name === "NotFoundError" ? "missing" : "failed";
};

interface Capture {
  readonly turn: number;
  readonly rate: number;
  close: () => void;
}
let capture: Capture | undefined;

async function open(wanted: Capture) {
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const stream = await navigator.mediaDevices.getUserMedia({ audio });
  const context = new AudioContext({ sampleRate: wanted.rate });
  const close = () => {
    for (const track of stream.getTracks()) track.stop();
    void context.close();
  };
  // Closed, or opened on another device, while the user's microphone was starting.
  if (capture !== wanted) return close();
  wanted.close = close;
  const url = URL.createObjectURL(new Blob([COLLECTOR], { type: "text/javascript" }));
  await context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
  if (capture !== wanted) return;
  const collector = new AudioWorkletNode(context, "collector");
  collector.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
    if (capture === wanted) send({ type: "audio", turn: wanted.turn, pcm: new Uint8Array(data) });
  };
  context.createMediaStreamSource(stream).connect(collector).connect(context.destination);
  stream.getAudioTracks()[0]?.addEventListener("ended", () => {
    if (capture === wanted) start(wanted.turn, wanted.rate);
  });
}

function start(turn: number, rate: number) {
  capture?.close();
  const wanted: Capture = { turn, rate, close: () => {} };
  capture = wanted;
  open(wanted).catch((cause: unknown) => {
    if (capture !== wanted) return;
    stop();
    send({ type: "failed", turn, why: failureOf(cause) });
  });
}

function stop() {
  capture?.close();
  capture = undefined;
}

let speaker: AudioContext | undefined;
let playing: AudioScheduledSourceNode[] = [];
let endsAt = 0;
/** Hushed, the rest of a reply is dropped until the next one starts. */
let accepting = false;
const spoken = new SpokenTurn((reply, cut) => send({ type: "reply-over", reply, cut }));

function speakers() {
  if (speaker === undefined) {
    speaker = new AudioContext();
    // Its device went away: what is queued never ends, and the next reply needs another.
    speaker.addEventListener("error", () => {
      hush(null);
      speaker = undefined;
      spoken.lost();
    });
  }
  void speaker.resume();
  return speaker;
}

/** An idle speaker holds no audio hardware. */
function rest(node: AudioScheduledSourceNode) {
  playing = playing.filter((other) => other !== node);
  if (playing.length === 0) void speaker?.suspend();
}

function hush(by: "stop" | "user" | "next" | null) {
  accepting = false;
  if (by !== null) spoken.cut(by);
  for (const node of playing) node.stop();
  endsAt = 0;
}

function play(pcm: Uint8Array, rate: number, first: boolean, reply?: number) {
  if (first) {
    hush("next");
    accepting = true;
    spoken.begin(reply);
  }
  const count = pcm.byteLength >> 1;
  if (!accepting || count === 0) return;
  const context = speakers();
  const buffer = context.createBuffer(1, count, rate);
  const samples = buffer.getChannelData(0);
  const bytes = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let at = 0; at < count; at += 1) samples[at] = bytes.getInt16(at * 2, true) / 32_768;
  const node = context.createBufferSource();
  node.buffer = buffer;
  node.connect(context.destination);
  const played = spoken.queued();
  node.addEventListener("ended", () => {
    rest(node);
    played();
  });
  playing.push(node);
  const at = Math.max(endsAt, context.currentTime);
  node.start(at);
  endsAt = at + buffer.duration;
}

/** The Mac's chimes (`VoiceSounds` in native/desktop-control/Launcher.swift). */
function chime(which: "start" | "end") {
  const context = speakers();
  const notes = which === "start" ? [523.25, 659.25] : [659.25, 493.88];
  for (const [index, pitch] of notes.entries()) {
    const at = context.currentTime + index * 0.06;
    const node = context.createOscillator();
    const volume = context.createGain();
    node.frequency.value = pitch;
    volume.gain.setValueAtTime(0, at);
    volume.gain.linearRampToValueAtTime(0.15, at + 0.012);
    volume.gain.exponentialRampToValueAtTime(0.015, at + 0.16);
    node.connect(volume).connect(context.destination);
    node.addEventListener("ended", () => rest(node));
    playing.push(node);
    node.start(at);
    node.stop(at + 0.16);
  }
}

ipcRenderer.on(TANDEM_VOICE_CHANNEL, (_event, update: TandemVoiceUpdate) => {
  switch (update.type) {
    case "capture":
      return update.turn === null ? stop() : start(update.turn, update.rate);
    case "play":
      return play(update.pcm, update.rate, update.first, update.reply);
    case "reply-end":
      if (update.cut && spoken.is(update.reply)) return hush("stop");
      return spoken.end(update.reply);
    case "hush":
      return hush(update.by);
    case "chime":
      return chime(update.which);
  }
});

window.addEventListener("DOMContentLoaded", () => {
  navigator.mediaDevices.addEventListener("devicechange", () => {
    if (capture !== undefined) start(capture.turn, capture.rate);
  });
});
