// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-date -- This browser and WebView transport runs without an Effect runtime.

import {
  createDuoControl,
  type DuoCommand,
  type DuoControlState,
  type DuoPose,
} from "./duoControl.ts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { createCanvasFrameSink, type DeviceFrameSink } from "./frame.ts";
import { type DeviceHubAccess, withDeviceHubQuery } from "./hubAccess.ts";
import {
  createIosKeyboard,
  isKeyChord,
  isModifierUsage,
  isTypedByPosition,
  isTypedText,
} from "./iosKeyboard.ts";
import { createKeyboardLayout, type KeyboardLayout } from "./keyboardLayout.ts";
import { DeviceKeyboardLayout, type DevicePlatform } from "@t3tools/contracts/device";
import { isMacPlatform } from "@t3tools/shared/keybindingMatching";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type DeviceStreamStatus = "connecting" | "streaming" | "error";

export interface DeviceScreenSize {
  readonly width: number;
  readonly height: number;
  readonly orientation: "portrait" | "portrait_upside_down" | "landscape_left" | "landscape_right";
  readonly screenId?: number;
  readonly supportsHingeAngle?: boolean;
  readonly supportsPhysicalOrientation?: boolean;
  readonly hingeAngle?: number;
  readonly hingePose?: DuoPose | null;
  readonly tableMode?: boolean;
  readonly tableModeAvailable?: boolean;
}

const screenConfigSchema = Schema.Struct({
  width: Schema.Finite.check(Schema.isGreaterThan(0)),
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
  orientation: Schema.Literals([
    "portrait",
    "portrait_upside_down",
    "landscape_left",
    "landscape_right",
  ]),
  inputUnavailable: Schema.optionalKey(Schema.Boolean),
  screenId: Schema.optionalKey(Schema.Number),
  supportsHingeAngle: Schema.optionalKey(Schema.Boolean),
  supportsPhysicalOrientation: Schema.optionalKey(Schema.Boolean),
  hingeAngle: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 180 })),
  ),
  hingePose: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["closed", "book", "open", "laptop", "tent"])),
  ),
  tableMode: Schema.optionalKey(Schema.Boolean),
  tableModeAvailable: Schema.optionalKey(Schema.Boolean),
});
const controlReplySchema = Schema.Struct({
  requestId: Schema.Int,
  ok: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
});
const decodeScreenConfig = Schema.decodeUnknownOption(screenConfigSchema);
const decodeKeyboardLayout = Schema.decodeUnknownOption(DeviceKeyboardLayout);
const decodeForegroundApp = Schema.decodeUnknownOption(Schema.Struct({ pid: Schema.Int }));
const decodeControlReply = Schema.decodeUnknownOption(controlReplySchema);
const iceServerSchema = Schema.Struct({
  urls: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  username: Schema.optionalKey(Schema.String),
  credential: Schema.optionalKey(Schema.String),
});
const webRtcSettingsSchema = Schema.Struct({
  transport: Schema.optionalKey(Schema.Unknown),
  iceServers: Schema.optionalKey(Schema.Array(iceServerSchema)),
  iceTransportPolicy: Schema.optionalKey(Schema.Literals(["all", "relay"])),
});
// serve-sim reports its stream settings as `streamSettings` (Expo) or `stream`.
const serveSimApiSchema = Schema.Struct({
  streamSettings: Schema.optionalKey(Schema.Unknown),
  stream: Schema.optionalKey(Schema.Unknown),
});
const decodeServeSimApi = Schema.decodeUnknownOption(serveSimApiSchema);
const decodeWebRtcSettings = Schema.decodeUnknownOption(webRtcSettingsSchema);
type WebRtcSettings = typeof webRtcSettingsSchema.Type;
const decodeLeaseEnd = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
);
const leaseEnded = (reason: string, resolve: M) => resolve(msg`Device lease ended: ${{ reason }}`);
const decodeTransportLocked = Schema.decodeUnknownOption(
  Schema.Struct({
    error: Schema.Literal("stream_transport_locked"),
    transport: Schema.Literal("webrtc"),
  }),
);
const decodeWebRtcAnswer = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("answer"), sdp: Schema.String }),
);

export interface DuoPanelSinks {
  readonly cover: DeviceFrameSink;
  readonly inner: DeviceFrameSink;
  /** Invalidate captured input synchronously, before React can commit the new layout. */
  readonly onScreen?: (screen: DeviceScreenSize) => void;
}

export interface DeviceStreamEvents {
  readonly onDuoControl?: (state: DuoControlState) => void;
  readonly onDuoUnavailable?: (detail?: string) => void;
  readonly onStatus: (status: DeviceStreamStatus, detail?: string) => void;
  readonly onScreen: (screen: DeviceScreenSize) => void;
  readonly onUnauthorized: () => void;
  /** Gets new access without restarting the stream, whose sockets outlive the ticket they opened with. */
  readonly renewAccess?: () => Promise<DeviceHubAccess | null>;
  /**
   * H.264 cannot be decoded here (no WebCodecs, or the simulator's profile is
   * unsupported); the owner should show an `<img>` instead of the canvas
   * and attach it with `setMjpegImage` so the client can observe real frames.
   */
  readonly onMjpegFallback: (url: string) => void;
  /**
   * The stream moved from MJPEG back to painting the canvas, because the
   * device serves WebRTC only; the owner should show the canvas again.
   */
  readonly onCanvasVideo?: () => void;
  readonly onInputConnected: (connected: boolean, detail?: string) => void;
}

export interface DeviceStreamTarget {
  /** Needed where one page can show devices of several environments. */
  readonly environmentId?: string;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly access: DeviceHubAccess;
  /** Native iOS WebViews can use MJPEG without cross-origin fetch or secure-context support. */
  readonly preferMjpeg?: boolean;
  readonly panelId?: 1 | 3;
  readonly videoOnly?: boolean;
  /** The host speaks only serve-sim's AVCC stream and input socket, on both platforms (Simlock). */
  readonly serveSimOnly?: boolean;
}

export type DeviceHardwareButton = "home" | "back" | "recents" | "power" | "appSwitcher";

const RETRY_DELAY_MS = 1_000;
const FIRST_FRAME_TIMEOUT_MS = 15_000;
// A WebRTC feed that shows no frame for this long is reconnected; checked
// every WEBRTC_STALL_CHECK_MS, so a transient `disconnected` peer that
// recovers is left alone.
const WEBRTC_STALL_TIMEOUT_MS = FIRST_FRAME_TIMEOUT_MS;
const WEBRTC_STALL_CHECK_MS = 5_000;
// An iOS viewer without WebCodecs tries WebRTC first and has MJPEG to fall
// back on, so it waits less for a first frame than a viewer with no fallback.
const IOS_WEBRTC_TRIAL_TIMEOUT_MS = 8_000;
const TRANSPORT_PROBE_TIMEOUT_MS = 5_000;
// Offers carry every candidate: serve-sim does not accept trickled ICE.
const ICE_GATHERING_TIMEOUT_MS = 2_000;
// A gathering cut short without a reflexive or relay candidate is retried
// with twice the deadline, up to this; then the offer goes as gathered. The
// whole sequence stays inside the first-frame deadline, which retries do
// not extend.
const ICE_GATHERING_MAX_TIMEOUT_MS = 4_000;
const MJPEG_FRAME_CHECK_MS = 250;
const FRAME_DURATION_US = 16_667;
const SEMU_MAGIC = 0x53454d55;
const SEMU_HEADER_BYTES = 16;
const SEMU_FLAG_KEY = 1;
const SOFT_DECODE_QUEUE = 8;
// expo-device-hub 0.15.3 serve-emu input.js MAX_TEXT_BYTES limits packets to 300 UTF-8 bytes.
const ANDROID_MAX_TEXT_BYTES = 300;
// The pinned hub queue depth is 128; the client does not read queue rejections.
const ANDROID_MAX_TEXT_CHUNKS = 64;
const HOME_DOUBLE_TAP_MS = 400;

const IOS_MSG_TOUCH = 0x03;
const IOS_MSG_BUTTON = 0x04;
const IOS_MSG_KEY = 0x06;
const IOS_MSG_ORIENTATION = 0x07;
const IOS_TAG_SCREEN_CONFIG = 0x82;
const IOS_TAG_INPUT_ADMITTED = 0x83;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** serve-sim requires a v4 UUID; `crypto.randomUUID` is missing over plain-HTTP LAN origins. */
function webRtcSessionId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const isWebCodecsSupported = (): boolean =>
  typeof globalThis !== "undefined" &&
  "VideoDecoder" in globalThis &&
  "EncodedVideoChunk" in globalThis;

function utf8ByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function taggedJson(tag: number, payload: unknown): Uint8Array<ArrayBuffer> {
  const json = encoder.encode(JSON.stringify(payload));
  const out = new Uint8Array(1 + json.length);
  out[0] = tag;
  out.set(json, 1);
  return out;
}

export function avcCodecString(bytes: Uint8Array): string {
  if (bytes.length < 4) return "avc1.42E01E";
  const hex = (byte: number) => byte.toString(16).padStart(2, "0");
  return `avc1.${hex(bytes[1]!)}${hex(bytes[2]!)}${hex(bytes[3]!)}`;
}

export function parseSemuPacket(raw: ArrayBuffer): {
  readonly data: Uint8Array;
  readonly isKey: boolean | null;
  readonly timestamp: number | null;
} {
  const bytes = new Uint8Array(raw);
  if (bytes.byteLength > SEMU_HEADER_BYTES) {
    const view = new DataView(raw, 0, SEMU_HEADER_BYTES);
    if (view.getUint32(0, false) === SEMU_MAGIC && view.getUint8(4) === 1) {
      const pts = view.getBigUint64(8, false);
      return {
        data: bytes.subarray(SEMU_HEADER_BYTES),
        isKey: (view.getUint8(5) & SEMU_FLAG_KEY) !== 0,
        timestamp: pts <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(pts) : null,
      };
    }
  }
  return { data: bytes, isKey: null, timestamp: null };
}

const isVideoSessionMessage = (text: string) => {
  try {
    const message = JSON.parse(text) as { type?: unknown };
    return message.type === "video-session";
  } catch {
    return false;
  }
};

export function scanAccessUnit(buf: Uint8Array): { isKey: boolean; sps: Uint8Array | null } {
  let isKey = false;
  let sps: Uint8Array | null = null;
  const len = buf.length;
  let i = 0;
  while (i + 2 < len) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      let codeLen = 0;
      if (buf[i + 2] === 1) codeLen = 3;
      else if (i + 3 < len && buf[i + 2] === 0 && buf[i + 3] === 1) codeLen = 4;
      if (codeLen) {
        const nalType = buf[i + codeLen]! & 0x1f;
        if (nalType === 7 && !sps) sps = buf.subarray(i + codeLen);
        if (nalType === 5) isKey = true;
        i += codeLen + 1;
        continue;
      }
    }
    i++;
  }
  return { isKey, sps };
}

export type AvccChunk = {
  readonly type: "description" | "keyframe" | "delta" | "seed" | "end";
  readonly payload: Uint8Array;
};

const AVCC_TAGS: Record<number, AvccChunk["type"] | undefined> = {
  1: "description",
  2: "keyframe",
  3: "delta",
  4: "seed",
  // Simlock's final frame on a lease that ended, carrying `{ reason }`.
  7: "end",
};

export class AvccDemuxer {
  private buffer = new Uint8Array(64 * 1024);
  private length = 0;

  push(bytes: Uint8Array): AvccChunk[] {
    if (this.length + bytes.length > this.buffer.length) {
      let capacity = this.buffer.length;
      while (capacity < this.length + bytes.length) capacity *= 2;
      const grown = new Uint8Array(capacity);
      grown.set(this.buffer.subarray(0, this.length));
      this.buffer = grown;
    }
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;

    const chunks: AvccChunk[] = [];
    let offset = 0;
    while (this.length - offset >= 4) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, 4);
      const frameLength = view.getUint32(0, false);
      if (this.length - offset - 4 < frameLength) break;
      if (frameLength >= 1) {
        const type = AVCC_TAGS[this.buffer[offset + 4]!];
        if (type) {
          chunks.push({ type, payload: this.buffer.slice(offset + 5, offset + 4 + frameLength) });
        }
      }
      offset += 4 + frameLength;
    }
    if (offset > 0) {
      this.buffer.copyWithin(0, offset, this.length);
      this.length -= offset;
    }
    return chunks;
  }

  reset(): void {
    this.length = 0;
  }
}

export interface DeviceStreamClient {
  readonly start: () => void;
  readonly stop: () => void;
  /**
   * `stop()` detaches it; attach a fresh image for each restart.
   */
  readonly setMjpegImage: (image: HTMLImageElement | null) => void;
  /** Normalized 0..1 coordinates in the displayed frame. */
  readonly sendTouch: (phase: "begin" | "move" | "end", x: number, y: number) => void;
  /** Whether to cancel the event. A key that takes a dead key's accent must reach `keypress`. */
  readonly sendKey: (event: KeyboardEvent, phase: "down" | "press" | "up") => boolean;
  /** Types text that a browser gave to a text field instead of to `sendKey`. */
  readonly typeText: (text: string) => void;
  /** Releases held keys. Call it when focus leaves the device, since their keyup goes elsewhere. */
  readonly releaseKeys: () => void;
  /** Android only: iOS input is HID key codes, which cannot carry arbitrary text. */
  readonly sendText: (text: string) => void;
  readonly pressButton: (button: DeviceHardwareButton) => void;
  readonly rotate: () => void;
  readonly setOrientation: (orientation: DeviceScreenSize["orientation"]) => void;
  readonly controlDuo: (command: DuoCommand) => void;
  readonly setDuoPanels: (panels: DuoPanelSinks | null) => void;
  readonly sendRawTouch: (phase: "begin" | "move" | "end", x: number, y: number) => void;
}

const HID_USAGE_BY_CODE: Readonly<Record<string, number>> = {
  Enter: 0x28,
  Escape: 0x29,
  Backspace: 0x2a,
  Tab: 0x2b,
  Space: 0x2c,
  Minus: 0x2d,
  Equal: 0x2e,
  BracketLeft: 0x2f,
  BracketRight: 0x30,
  Backslash: 0x31,
  Semicolon: 0x33,
  Quote: 0x34,
  Backquote: 0x35,
  Comma: 0x36,
  Period: 0x37,
  Slash: 0x38,
  Delete: 0x4c,
  ArrowRight: 0x4f,
  ArrowLeft: 0x50,
  ArrowDown: 0x51,
  ArrowUp: 0x52,
  NumpadDivide: 0x54,
  NumpadMultiply: 0x55,
  NumpadSubtract: 0x56,
  NumpadAdd: 0x57,
  NumpadEnter: 0x58,
  Numpad1: 0x59,
  Numpad2: 0x5a,
  Numpad3: 0x5b,
  Numpad4: 0x5c,
  Numpad5: 0x5d,
  Numpad6: 0x5e,
  Numpad7: 0x5f,
  Numpad8: 0x60,
  Numpad9: 0x61,
  Numpad0: 0x62,
  NumpadDecimal: 0x63,
  IntlBackslash: 0x64,
  NumpadEqual: 0x67,
  ControlLeft: 0xe0,
  ShiftLeft: 0xe1,
  AltLeft: 0xe2,
  MetaLeft: 0xe3,
  ControlRight: 0xe4,
  ShiftRight: 0xe5,
  AltRight: 0xe6,
  MetaRight: 0xe7,
};

function hidUsageForCode(code: string): number | null {
  if (/^Key[A-Z]$/.test(code)) return 0x04 + (code.charCodeAt(3) - 65);
  if (/^Digit[1-9]$/.test(code)) return 0x1e + (code.charCodeAt(5) - 49);
  if (code === "Digit0") return 0x27;
  return HID_USAGE_BY_CODE[code] ?? null;
}

const ANDROID_KEYCODE_BY_KEY: Readonly<Record<string, number>> = {
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Tab: 61,
  Enter: 66,
  Backspace: 67,
  Delete: 112,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
};

const IOS_ORIENTATIONS: ReadonlyArray<DeviceScreenSize["orientation"]> = [
  "portrait",
  "landscape_left",
  "portrait_upside_down",
  "landscape_right",
];

// iOS drops keys that are this close to a touch, and reports nothing when it has handled them.
const IOS_TOUCH_GAP_MS = 150;

// iOS fixes an app's layout at its first hardware key, until the app restarts, and does not report
// it. Kept outside the client, so an app is still known after the panel closes and opens.
const iosAppLayouts = new Map<string, KeyboardLayout | null>();
const MAX_IOS_APP_LAYOUTS = 100;
const rememberIosAppLayout = (app: string, layout: KeyboardLayout | null) => {
  iosAppLayouts.delete(app);
  iosAppLayouts.set(app, layout);
  const [oldest] = iosAppLayouts.keys();
  if (iosAppLayouts.size > MAX_IOS_APP_LAYOUTS && oldest !== undefined)
    iosAppLayouts.delete(oldest);
};

export function createDeviceStreamClient(
  target: DeviceStreamTarget,
  output: HTMLCanvasElement | DeviceFrameSink,
  events: DeviceStreamEvents,
  resolve: M = mSource,
): DeviceStreamClient {
  const { platform, deviceId } = target;
  let { access } = target;
  const sink = "present" in output ? output : createCanvasFrameSink(output);
  // Android normally streams over serve-emu's socket; a serve-sim-only host serves it like iOS.
  const serveSimOnly = target.serveSimOnly === true;
  const avcc = platform === "ios" || serveSimOnly;
  const vendor = avcc ? "/vendor/serve-sim" : "/vendor/serve-emu";
  const device = encodeURIComponent(deviceId);
  const httpUrl = (path: string) =>
    withDeviceHubQuery(`${access.httpBase}${vendor}${path}`, access);
  const wsUrl = (path: string) => withDeviceHubQuery(`${access.wsBase}${vendor}${path}`, access);
  const useWebCodecs =
    isWebCodecsSupported() && !(platform === "ios" && target.preferMjpeg && !serveSimOnly);

  let stopped = true;
  let lastHomePress = -Infinity;
  let socket: WebSocket | null = null;
  let controller: AbortController | null = null;
  const retryTimers = new Map<"video" | "input", ReturnType<typeof setTimeout>>();
  let primeController: AbortController | null = null;
  let videoDecoder: VideoDecoder | null = null;
  let decodedVideoGeneration: number | null = null;
  let iosInputAdmitted = false;
  let iosInputUnavailable = false;
  // Simlock serves no route that tells the layout or the app in front.
  const canReadIosLayout = platform === "ios" && !serveSimOnly;
  // Undefined until it is read once. Null when it is not known, so keys go by position.
  let iosKeyboardLayout: KeyboardLayout | null | undefined = serveSimOnly ? null : undefined;
  let firstIosLayout: Promise<void> | null = null;
  let iosApp: string | null = null;
  let iosAppMayHaveChanged = canReadIosLayout;
  let unconfirmedIosApp: string | null = null;
  let iosConfirmation: AbortController | null = null;
  let iosKeySent = false;
  let iosLookupFailed = false;
  let iosLookupRetry: AbortController | null = null;
  let iosLookup: { cancel: AbortController; done: Promise<void>; hasSentKey: boolean } | null =
    null;
  let typingWaitsFor: Promise<void> | null = null;
  // Typing waits here when its layout must be looked up first. Input that comes after it waits too,
  // so text does not end up in a field the user taps next.
  type Input = {
    run: () => void;
    kind: "typing" | "touch" | "release" | "other";
    at: number;
    /** The key that typing sends, unless that depends on an accent. */
    key?: KeyboardEvent | undefined;
  };
  const waitingInput: Array<Input> = [];
  let lastInput = { kind: "other", at: -Infinity, ranAt: -Infinity };
  let inputTimer: ReturnType<typeof setTimeout> | null = null;
  let deadKey: KeyboardEvent | null = null;
  let accentedKey: KeyboardEvent | null = null;
  let deadKeyBefore: KeyboardEvent | null = null;
  let timestamp = 0;
  let awaitingKeyframe = true;
  let screen: DeviceScreenSize | null = null;
  let firstFrame = false;
  let configuring = false;
  let mjpeg = false;
  // Without WebCodecs an iOS feed tries WebRTC before MJPEG and drops to MJPEG once if a
  // first-frame window passes without video. Cleared then, so MJPEG errors cannot bounce it.
  let mjpegIfWebRtcStalls = false;
  let generation = 0;
  let decoderEpoch = 0;
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let videoReadTimer: ReturnType<typeof setTimeout> | null = null;
  let mjpegImage: HTMLImageElement | null = null;
  let releaseImage: (() => void) | null = null;
  let videoGeneration = 0;
  let panelClients: DeviceStreamClient[] = [];
  let panelSinks: DuoPanelSinks | null = null;
  let rotationCursor: DeviceScreenSize["orientation"] | null = null;
  let pendingOrientation: { requestId: number } | null = null;
  let iceGatheringDeadlineMs = ICE_GATHERING_TIMEOUT_MS;
  let peer: { connection: RTCPeerConnection; sessionId: string; video: HTMLVideoElement } | null =
    null;
  const duoControl = createDuoControl({
    send(request) {
      if (
        !iosInputAdmitted ||
        iosInputUnavailable ||
        socket?.readyState !== WebSocket.OPEN ||
        !screen?.supportsHingeAngle
      )
        return false;
      if (request.command.control === "physical" && !screen.supportsPhysicalOrientation)
        return false;
      try {
        pendingOrientation = null;
        if (request.command.control === "orientation") {
          const value = request.command.value;
          pendingOrientation = { requestId: request.requestId };
          rotationCursor = value;
          // Upstream serializes orientation with hinge commands, then broadcasts config.
          // An orientation-locked app can keep its framebuffer orientation after the sensor rotates.
          socket.send(taggedJson(IOS_MSG_ORIENTATION, { orientation: value }));
        } else socket.send(taggedJson(0x10, request));
        return true;
      } catch {
        return false;
      }
    },
    onChange(state) {
      if (!state.pending) pendingOrientation = null;
      events.onDuoControl?.(state);
    },
  });
  const videoPath = `/helper/${device}${target.panelId ? `/panel/${target.panelId}` : ""}/stream.avcc`;

  const mjpegUrl = () => httpUrl(`/helper/${device}/stream.mjpeg`);

  const setStatus = (status: DeviceStreamStatus, detail?: string) => {
    if (!stopped) events.onStatus(status, detail);
  };

  const clearFrameTimer = () => {
    if (frameTimer !== null) clearTimeout(frameTimer);
    frameTimer = null;
  };

  const fail = (detail: string) => {
    if (stopped) return;
    stop();
    events.onInputConnected(false, detail);
    events.onStatus("error", detail);
  };

  const connecting = (detail?: string) => {
    firstFrame = false;
    if (frameTimer === null) {
      frameTimer = setTimeout(
        () =>
          mjpegIfWebRtcStalls
            ? webRtcToMjpeg()
            : fail(resolve(msg("No video received from the device. Reconnect to try again."))),
        mjpegIfWebRtcStalls ? IOS_WEBRTC_TRIAL_TIMEOUT_MS : FIRST_FRAME_TIMEOUT_MS,
      );
    }
    setStatus("connecting", detail);
  };

  const frameReceived = () => {
    if (firstFrame) return;
    firstFrame = true;
    clearFrameTimer();
    setStatus("streaming");
  };

  const observeMjpegImage = () => {
    releaseImage?.();
    releaseImage = null;
    const image = mjpegImage;
    if (!image || stopped || !mjpeg) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let released = false;
    const check = () => {
      if (released || stopped) return;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (image.naturalWidth > 0 && image.naturalHeight > 0) frameReceived();
      else {
        // Multipart images may not emit load until the response ends.
        timer = setTimeout(check, MJPEG_FRAME_CHECK_MS);
      }
    };
    const error = () => {
      if (released) return;
      const failure = resolve(msg("Could not receive the device stream. Reconnect to try again."));
      // An <img> cannot read the 409 that a WebRTC-only serve-sim answers with.
      if (typeof RTCPeerConnection === "undefined") fail(failure);
      else void switchToWebRtc(failure, false);
    };
    image.addEventListener("load", check);
    image.addEventListener("error", error);
    releaseImage = () => {
      released = true;
      if (timer !== null) clearTimeout(timer);
      image.removeEventListener("load", check);
      image.removeEventListener("error", error);
      image.removeAttribute("src");
    };
    image.src = mjpegUrl();
    check();
  };

  const setMjpegImage = (image: HTMLImageElement | null) => {
    if (mjpegImage === image) return;
    releaseImage?.();
    releaseImage = null;
    mjpegImage = image;
    observeMjpegImage();
  };

  const fallBackToMjpeg = () => {
    if (stopped || mjpeg) return;
    mjpeg = true;
    controller?.abort();
    controller = null;
    closeDecoder();
    connecting();
    events.onMjpegFallback(mjpegUrl());
    if (!releaseImage) observeMjpegImage();
  };

  const paint = (source: CanvasImageSource, width: number, height: number) => {
    if (stopped) return;
    if (!avcc && (screen?.width !== width || screen.height !== height)) {
      screen = { width, height, orientation: width > height ? "landscape_left" : "portrait" };
      events.onScreen(screen);
    }
    if (!sink.present(source, width, height)) {
      fail(resolve(msg("Could not display the device stream. Reconnect to try again.")));
      return;
    }
    frameReceived();
  };

  const closeDecoder = () => {
    decoderEpoch++;
    try {
      videoDecoder?.close();
    } catch {}
    videoDecoder = null;
    awaitingKeyframe = true;
  };

  const recoverDecoder = () => {
    if (serveSimOnly) {
      // A new AVCC request starts a fresh capture with a keyframe; there is no MJPEG.
      closeDecoder();
      controller?.abort();
    } else if (platform === "ios") fallBackToMjpeg();
    else {
      closeDecoder();
      connecting(resolve(msg("Video decoder restarted.")));
      requestKeyframe();
    }
  };

  const makeDecoder = () => {
    const feedGeneration = videoGeneration;
    const decoder = new VideoDecoder({
      output: (frame) => {
        try {
          if (videoDecoder === decoder && (!avcc || feedGeneration === videoGeneration)) {
            decodedVideoGeneration = feedGeneration;
            paint(frame, frame.displayWidth, frame.displayHeight);
          }
        } finally {
          frame.close();
        }
      },
      error: () => {
        if (stopped || videoDecoder !== decoder || (avcc && feedGeneration !== videoGeneration))
          return;
        recoverDecoder();
      },
    });
    return decoder;
  };

  const configureDecoder = async (
    config: VideoDecoderConfig,
    isCurrent = () => !stopped,
  ): Promise<boolean> => {
    const epoch = decoderEpoch;
    const full: VideoDecoderConfig = { ...config, optimizeForLatency: true };
    const support = await VideoDecoder.isConfigSupported(full).catch(() => ({ supported: false }));
    if (!isCurrent() || epoch !== decoderEpoch) return false;
    if (!support.supported) {
      if (platform === "android")
        fail(resolve(msg`This browser cannot decode ${{ codec: config.codec }}.`));
      return false;
    }
    try {
      if (!videoDecoder || videoDecoder.state === "closed") videoDecoder = makeDecoder();
      videoDecoder.configure(full);
      return true;
    } catch (cause) {
      if (platform === "android")
        fail(resolve(msg`Video decoder: ${{ message: (cause as Error).message }}`));
      return false;
    }
  };

  const decode = (isKey: boolean, data: Uint8Array, pts?: number | null) => {
    if (!videoDecoder || videoDecoder.state !== "configured") return;
    if (awaitingKeyframe) {
      if (!isKey) return;
      awaitingKeyframe = false;
    }
    if (videoDecoder.decodeQueueSize > SOFT_DECODE_QUEUE) {
      if (!avcc) {
        recoverDecoder();
        return;
      }
      // Native IDRs are spaced by frame count, so an idle simulator may take
      // minutes to produce one. A new AVCC subscription forces a fresh IDR.
      controller?.abort();
      closeDecoder();
      return;
    }
    try {
      videoDecoder.decode(
        new EncodedVideoChunk({
          type: isKey ? "key" : "delta",
          timestamp: pts ?? timestamp,
          data,
        }),
      );
      timestamp += FRAME_DURATION_US;
    } catch {
      recoverDecoder();
    }
  };

  const requestKeyframe = () => {
    if (platform === "android" && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "reset-video", ack: false }));
    }
  };

  const scheduleRetry = (channel: "video" | "input", run: () => void) => {
    if (stopped || retryTimers.has(channel)) return;
    retryTimers.set(
      channel,
      setTimeout(() => {
        retryTimers.delete(channel);
        run();
      }, RETRY_DELAY_MS),
    );
  };

  const handleUnauthorized = () => {
    stop();
    events.onInputConnected(false);
    events.onUnauthorized();
  };

  const readIosVideo = async () => {
    const lifecycle = generation;
    const feedGeneration = ++videoGeneration;
    const demuxer = new AvccDemuxer();
    const videoController = new AbortController();
    controller = videoController;
    const isCurrent = () =>
      !stopped &&
      generation === lifecycle &&
      videoGeneration === feedGeneration &&
      controller === videoController;
    let retryDetail: string | undefined;
    let leaseEnd: string | undefined;
    try {
      const response = await fetch(httpUrl(videoPath), {
        signal: videoController.signal,
        credentials: access.credentials ? "include" : "same-origin",
      });
      if (!isCurrent()) {
        await response.body?.cancel();
        return;
      }
      if (response.status === 401 || response.status === 403) return handleUnauthorized();
      if (response.status === 409 && !target.panelId) {
        const locked = decodeTransportLocked(await response.json().catch(() => null));
        if (Option.isSome(locked)) {
          if (!isCurrent()) return;
          controller = null;
          void switchToWebRtc(
            resolve(msg("This browser cannot play this device's WebRTC stream.")),
            true,
          );
          return;
        }
      }
      // Simlock routes this path for as long as the lease lives, so a 404 means it ended.
      if (serveSimOnly && response.status === 404) {
        await response.body?.cancel();
        return fail(resolve(msg("This device is no longer available. Open it again to continue.")));
      }
      if (target.panelId && [400, 404, 405, 410].includes(response.status)) {
        await response.body?.cancel();
        setStatus(
          "error",
          resolve(msg("This Device Hub does not provide fixed Duo display feeds.")),
        );
        return;
      }
      if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);
      const reader = response.body.getReader();
      for (;;) {
        // An AVCC body can stay open after its helper stops producing frames.
        const timer = setTimeout(() => {
          if (!isCurrent()) return;
          retryDetail = resolve(msg("Device stream stopped receiving video. Reconnecting…"));
          videoController.abort();
        }, FIRST_FRAME_TIMEOUT_MS);
        videoReadTimer = timer;
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } finally {
          clearTimeout(timer);
          if (videoReadTimer === timer) videoReadTimer = null;
        }
        const { done, value } = result;
        if (!isCurrent()) return;
        if (done) break;
        for (const chunk of demuxer.push(value)) {
          if (videoController.signal.aborted) break;
          switch (chunk.type) {
            case "seed":
              void createImageBitmap(new Blob([chunk.payload as BlobPart], { type: "image/jpeg" }))
                .then((bitmap) => {
                  try {
                    if (isCurrent() && decodedVideoGeneration !== feedGeneration)
                      paint(bitmap, bitmap.width, bitmap.height);
                  } finally {
                    bitmap.close();
                  }
                })
                .catch(() => {});
              break;
            case "description": {
              awaitingKeyframe = true;
              const configured = await configureDecoder(
                {
                  codec: avcCodecString(chunk.payload),
                  description: chunk.payload,
                },
                isCurrent,
              );
              if (!isCurrent()) return;
              if (!configured) {
                await reader.cancel().catch(() => {});
                if (!isCurrent()) return;
                if (serveSimOnly)
                  setStatus(
                    "error",
                    resolve(
                      msg`This browser cannot decode this device's ${{ codec: avcCodecString(chunk.payload) }} stream.`,
                    ),
                  );
                else if (target.videoOnly)
                  setStatus(
                    "error",
                    resolve(
                      msg`This browser cannot decode the Duo panel's ${{ codec: avcCodecString(chunk.payload) }} stream.`,
                    ),
                  );
                else fallBackToMjpeg();
                return;
              }
              break;
            }
            case "keyframe":
            case "delta":
              decode(chunk.type === "keyframe", chunk.payload);
              break;
            case "end": {
              const end = decodeLeaseEnd(decoder.decode(chunk.payload));
              leaseEnd = Option.isSome(end) ? end.value.reason : "ended";
              break;
            }
          }
        }
      }
    } catch (cause) {
      if (!isCurrent()) return;
      retryDetail ??= videoController.signal.aborted
        ? resolve(msg("Video decoder fell behind. Reconnecting…"))
        : (cause as Error).message;
    }
    if (isCurrent()) {
      if (leaseEnd !== undefined) return fail(leaseEnded(leaseEnd, resolve));
      controller = null;
      videoController.abort();
      closeDecoder();
      connecting(retryDetail);
      scheduleRetry("video", () => void readIosVideo());
    }
  };

  /**
   * serve-sim's helper only accepts HID and pushes its screen config once
   * screen capture is running, and the AVCC stream does not reliably start
   * it. Touching the MJPEG endpoint does; one aborted request is enough.
   */
  const primeIosHelper = async (session: number) => {
    const controller = new AbortController();
    primeController = controller;
    const timeout = setTimeout(() => controller.abort(), 2_000);
    try {
      const response = await fetch(httpUrl(`/helper/${device}/stream.mjpeg`), {
        signal: controller.signal,
        credentials: access.credentials ? "include" : "same-origin",
      });
      if (stopped || generation !== session) return;
      if (response.status === 401 || response.status === 403) return handleUnauthorized();
      await response.body?.getReader().read();
    } catch {
    } finally {
      clearTimeout(timeout);
      controller.abort();
      if (primeController === controller) primeController = null;
    }
  };

  const probeStreamSettings = async (): Promise<WebRtcSettings | null> => {
    const probe = new AbortController();
    const timeout = setTimeout(() => probe.abort(), TRANSPORT_PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(httpUrl(`/api?device=${device}`), {
        signal: probe.signal,
        credentials: access.credentials ? "include" : "same-origin",
      });
      if (!response.ok) return null;
      const api = decodeServeSimApi(await response.json());
      if (Option.isNone(api)) return null;
      const settings = decodeWebRtcSettings(api.value.streamSettings ?? api.value.stream);
      return Option.isSome(settings) ? settings.value : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  /**
   * serve-sim can be locked to WebRTC (an Expo Simulator always is), and then
   * refuses AVCC and MJPEG; serve-emu advertises WebRTC the same way. An
   * unreadable answer keeps the default path.
   */
  const probeWebRtc = async () => {
    const settings = await probeStreamSettings();
    return settings?.transport === "webrtc" ? settings : null;
  };

  const webRtcUrl = (action: "offer" | "close") =>
    httpUrl(avcc ? `/helper/${device}/webrtc/${action}` : `/webrtc/${action}?device=${device}`);

  const closePeer = () => {
    const current = peer;
    if (!current) return;
    peer = null;
    current.connection.close();
    current.video.srcObject = null;
    current.video.remove();
    // Releases the capture session; best effort because the page may be unloading.
    void fetch(webRtcUrl("close"), {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: current.sessionId }),
      credentials: access.credentials ? "include" : "same-origin",
    }).catch(() => {});
  };

  const readWebRtc = async (settings: WebRtcSettings) => {
    const lifecycle = generation;
    const feedGeneration = ++videoGeneration;
    closePeer();
    const connection = new RTCPeerConnection({
      ...(settings.iceServers
        ? {
            iceServers: settings.iceServers.map((server) => ({
              ...server,
              urls: typeof server.urls === "string" ? server.urls : [...server.urls],
            })),
          }
        : {}),
      iceTransportPolicy: settings.iceTransportPolicy ?? "all",
    });
    // Frames only reach requestVideoFrameCallback from a video that is in the
    // document; it stays invisible because the sink paints them.
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("aria-hidden", "true");
    video.style.cssText =
      "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:0;top:0";
    document.body.append(video);
    const current = { connection, sessionId: webRtcSessionId(), video };
    peer = current;
    const isCurrent = () =>
      !stopped &&
      generation === lifecycle &&
      videoGeneration === feedGeneration &&
      peer === current;
    // After the first frame nothing else bounds a feed that stops: the peer
    // can sit `disconnected` with the last frame on the canvas. A long gap
    // between frames reconnects through the same path as a failed connection.
    let checksWithoutFrame = 0;
    let watchdog: ReturnType<typeof setInterval> | null = null;
    const clearWatchdog = () => {
      if (watchdog !== null) clearInterval(watchdog);
      watchdog = null;
    };
    const retry = (detail: string) => {
      clearWatchdog();
      if (!isCurrent()) return;
      closePeer();
      connecting(detail);
      scheduleRetry("video", () => void readWebRtc(settings));
    };
    const presentFrame = () => {
      if (!isCurrent()) {
        clearWatchdog();
        return;
      }
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        paint(video, video.videoWidth, video.videoHeight);
        checksWithoutFrame = 0;
        watchdog ??= setInterval(() => {
          if (!isCurrent()) return clearWatchdog();
          checksWithoutFrame++;
          if (checksWithoutFrame * WEBRTC_STALL_CHECK_MS >= WEBRTC_STALL_TIMEOUT_MS) {
            retry(resolve(msg("Device stream stalled. Reconnecting…")));
          }
        }, WEBRTC_STALL_CHECK_MS);
      }
      video.requestVideoFrameCallback(presentFrame);
    };
    const transceiver = connection.addTransceiver("video", { direction: "recvonly" });
    const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs ?? [];
    if (codecs.length > 0) {
      // serve-sim encodes H.264; other codecs stay as fallbacks it may refuse.
      transceiver.setCodecPreferences([
        ...codecs.filter((codec) => codec.mimeType.toLowerCase() === "video/h264"),
        ...codecs.filter((codec) => codec.mimeType.toLowerCase() !== "video/h264"),
      ]);
    }
    connection.ontrack = (event) => {
      if (!isCurrent()) return;
      iceGatheringDeadlineMs = ICE_GATHERING_TIMEOUT_MS;
      video.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      void video.play().catch(() => {});
      video.requestVideoFrameCallback(presentFrame);
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "failed")
        retry(resolve(msg("Device stream connection failed. Reconnecting…")));
    };
    try {
      await connection.setLocalDescription(await connection.createOffer());
      const gathered = await new Promise<boolean>((resolve) => {
        if (connection.iceGatheringState === "complete") return resolve(true);
        const timer = setTimeout(() => done(false), iceGatheringDeadlineMs);
        function done(complete: boolean) {
          clearTimeout(timer);
          connection.removeEventListener("icegatheringstatechange", changed);
          resolve(complete);
        }
        function changed() {
          if (connection.iceGatheringState === "complete") done(true);
        }
        connection.addEventListener("icegatheringstatechange", changed);
      });
      if (!isCurrent()) return;
      // serve-sim takes all candidates in the offer; later candidates never trickle.
      // Cloud simulators need a reflexive or relay candidate, so retry incomplete offers with
      // longer deadlines up to the bound, then send what was gathered.
      const sdp = connection.localDescription?.sdp ?? "";
      if (
        !gathered &&
        !/^a=candidate:.* typ (?:srflx|relay)\b/m.test(sdp) &&
        iceGatheringDeadlineMs < ICE_GATHERING_MAX_TIMEOUT_MS
      ) {
        iceGatheringDeadlineMs = Math.min(iceGatheringDeadlineMs * 2, ICE_GATHERING_MAX_TIMEOUT_MS);
        return retry(resolve(msg("Device stream found no network candidates yet. Retrying…")));
      }
      const response = await fetch(webRtcUrl("offer"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "offer",
          sdp: connection.localDescription?.sdp,
          sessionId: current.sessionId,
          codec: "h264",
        }),
        credentials: access.credentials ? "include" : "same-origin",
      });
      if (!isCurrent()) {
        await response.body?.cancel();
        return;
      }
      if (response.status === 401 || response.status === 403) return handleUnauthorized();
      // 409: another viewer is still negotiating with this simulator.
      if (!response.ok) {
        // Any other refusal means this serve-sim will not stream WebRTC.
        if (mjpegIfWebRtcStalls && response.status !== 409) return webRtcToMjpeg();
        return retry(
          resolve(msg`Device stream offer failed (${{ status: response.status }}). Retrying…`),
        );
      }
      const answer = decodeWebRtcAnswer(await response.json());
      if (!isCurrent()) return;
      if (Option.isNone(answer))
        return retry(resolve(msg("Device stream returned an invalid answer. Retrying…")));
      await connection.setRemoteDescription(answer.value);
    } catch (cause) {
      retry((cause as Error).message);
    }
  };

  const webRtcToMjpeg = () => {
    mjpegIfWebRtcStalls = false;
    videoGeneration++;
    closePeer();
    clearTimeout(retryTimers.get("video"));
    retryTimers.delete("video");
    clearFrameTimer();
    fallBackToMjpeg();
  };

  const startIosWithoutWebCodecs = async () => {
    const session = generation;
    const feedGeneration = videoGeneration;
    if (typeof RTCPeerConnection === "undefined" || target.preferMjpeg || target.panelId)
      return fallBackToMjpeg();
    // serve-sim answers WebRTC offers whatever transport /api reports; a
    // hub started without `--transport` reports "http" and may still carry
    // ICE servers.
    const settings = (await probeStreamSettings()) ?? {};
    if (stopped || generation !== session || videoGeneration !== feedGeneration) return;
    // A host that reports "webrtc" refuses MJPEG, so only the others get the fallback.
    mjpegIfWebRtcStalls = settings.transport !== "webrtc";
    // The probe used part of the first-frame window; the WebRTC attempt gets its own.
    clearFrameTimer();
    connecting();
    // A restart can follow an MJPEG fallback that left the canvas hidden.
    if (mjpeg) {
      mjpeg = false;
      releaseImage?.();
      releaseImage = null;
    }
    events.onCanvasVideo?.();
    void readWebRtc(settings);
  };

  /**
   * Called once AVCC or MJPEG was refused. `locked` means serve-sim already
   * said it streams WebRTC only, so a missing /api answer still switches.
   */
  const switchToWebRtc = async (failure: string, locked: boolean) => {
    const session = generation;
    if (typeof RTCPeerConnection === "undefined") return fail(failure);
    const settings = (await probeWebRtc()) ?? (locked ? { transport: "webrtc" as const } : null);
    if (stopped || generation !== session) return;
    if (!settings) return fail(failure);
    if (mjpeg) {
      mjpeg = false;
      releaseImage?.();
      releaseImage = null;
      events.onCanvasVideo?.();
    }
    // MJPEG may have shown frames already: say the stream is connecting again
    // rather than leave a blank canvas until the first WebRTC frame.
    connecting(resolve(msg("Switching to WebRTC.")));
    void readWebRtc(settings);
  };

  const startDuoVideo = (panels: DuoPanelSinks) => {
    for (const panel of panelClients) panel.stop();
    // Physical handoff elects a native surface. Fixed-panel encoders can keep
    // an inactive shutdown frame after election, so this build uses one active
    // feed instead of decoding a third stream alongside the two fixed feeds.
    const ids = screen?.supportsPhysicalOrientation ? ([null] as const) : ([1, 3] as const);
    panelClients = ids.map((id) => {
      const output = id === 1 ? panels.cover : panels.inner;
      return createDeviceStreamClient(
        { ...target, access, ...(id === null ? {} : { panelId: id }), videoOnly: true },
        {
          present(source, width, height) {
            if (id === null) {
              return sink.present(source, width, height);
            }
            // An inactive native LCD can emit its shutdown black frame. Retain its last useful image.
            if (screen?.screenId !== id) return true;
            const retained = output.present(source, width, height);
            const primary = sink.present(source, width, height);
            return retained && primary;
          },
        },
        {
          onStatus: (status, detail) => {
            if (status === "error") events.onDuoUnavailable?.(detail);
            else if (status === "streaming") frameReceived();
          },
          onScreen: () => {},
          onInputConnected: () => {},
          onMjpegFallback: () => {},
          onUnauthorized: handleUnauthorized,
        },
      );
    });
    for (const panel of panelClients) panel.start();
  };

  let accessRenewal: Promise<void> | null = null;
  // Shared, and it outlives a lookup that ran out of time, so the next lookup has the new access.
  const renewAccess = () =>
    (accessRenewal ??= (async () => {
      try {
        access = (await events.renewAccess?.()) ?? access;
      } finally {
        accessRenewal = null;
      }
    })());

  /** Undefined when it fails. The stream works without these answers, so that never stops it. */
  const fetchJson = async (
    getUrl: () => string,
    timeoutMs: number,
    cancel: AbortSignal,
  ): Promise<unknown> => {
    // AbortSignal.any needs Safari 17.4, and the mobile page also runs on older ones.
    const request = new AbortController();
    const { signal } = request;
    for (const source of [cancel, AbortSignal.timeout(timeoutMs)])
      source.addEventListener("abort", () => request.abort(), { once: true });
    const read = () =>
      fetch(getUrl(), { credentials: access.credentials ? "include" : "same-origin", signal });
    const isRefused = ({ status }: Response) => status === 401 || status === 403;
    try {
      let response = await read();
      if (events.renewAccess && isRefused(response)) {
        signal.throwIfAborted();
        await Promise.race([
          renewAccess(),
          new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true })),
        ]);
        response = await read();
      }
      return signal.aborted || isRefused(response) ? undefined : await response.json();
    } catch {
      return undefined;
    }
  };

  const readIosKeyboardLayout = async (cancel: AbortSignal, timeoutMs = 10_000) => {
    const getUrl = () =>
      withDeviceHubQuery(`${access.httpBase}/keyboard-layout?device=${device}`, access);
    const read = decodeKeyboardLayout(await fetchJson(getUrl, timeoutMs, cancel));
    return Option.isSome(read) ? read.value && createKeyboardLayout(read.value) : undefined;
  };

  // Hosts can have the same device and process IDs. Renewed access can have another URL.
  const iosDeviceKey = () =>
    `${target.environmentId ?? target.access.httpBase} ${access.query.hostId ?? ""} ${deviceId} `;

  /** Whether the user switched keyboards, so the app in front decides the layout. */
  const iosAppsDiffer = () => {
    const layouts = new Set<string | undefined>();
    for (const [app, layout] of iosAppLayouts)
      if (app.startsWith(iosDeviceKey())) layouts.add(layout?.id);
    return layouts.size > 1;
  };

  /** Read at the first touch, which usually comes before the first key, so typing rarely waits. */
  const readFirstIosLayout = () =>
    (firstIosLayout ??= readIosKeyboardLayout(new AbortController().signal, 4_000).then(
      (layout) => {
        if (iosKeyboardLayout === undefined) iosKeyboardLayout = layout ?? null;
      },
    ));

  const findIosAppLayout = async (cancel: AbortSignal, layoutTimeoutMs?: number) => {
    const foreground = decodeForegroundApp(
      await fetchJson(() => httpUrl(`/helper/${device}/foreground`), 2_000, cancel),
    );
    if (cancel.aborted) return;
    iosApp = Option.isSome(foreground) ? `${iosDeviceKey()}${foreground.value.pid}` : null;
    if (iosApp !== unconfirmedIosApp) unconfirmedIosApp = null;
    let layout = iosApp === null ? undefined : iosAppLayouts.get(iosApp);
    if (layout === undefined) {
      layout = await readIosKeyboardLayout(cancel, layoutTimeoutMs);
      if (cancel.aborted) return;
      if (layout !== undefined) unconfirmedIosApp = iosApp;
    }
    // Apps share a layout unless the user switched keyboards, so after a failed lookup the last one
    // is a better guess than key positions.
    iosKeyboardLayout = layout === undefined ? (iosKeyboardLayout ?? null) : layout;
    iosLookupFailed = layout === undefined;
  };

  const rememberUnconfirmedIosApp = () => {
    if (unconfirmedIosApp !== null && iosKeyboardLayout !== undefined)
      rememberIosAppLayout(unconfirmedIosApp, iosKeyboardLayout);
  };

  /** Finds the layout of the app in front. */
  const startIosLookup = () => {
    // A retry for the app that was in front would overwrite this one's answer.
    iosLookupRetry?.abort();
    iosAppMayHaveChanged = false;
    const cancel = new AbortController();
    // Typing and taps can wait for this, so a stuck host must not hold them back for long.
    const done = findIosAppLayout(cancel.signal, 4_000).then(() => {
      if (iosLookup !== lookup) return;
      iosLookup = null;
      if (lookup.hasSentKey) rememberUnconfirmedIosApp();
    });
    const lookup = { cancel, done, hasSentKey: false };
    iosLookup = lookup;
  };

  const waitForIosLayout = (ready: Promise<void>) => {
    // iOS repeats a key that stays down, so no release waits for the lookup. Each one also runs
    // again in its turn, for a press that still waits.
    for (const { kind, run } of waitingInput) if (kind === "release") run();
    typingWaitsFor = ready;
    void ready.then(() => {
      if (typingWaitsFor !== ready) return;
      typingWaitsFor = null;
      runWaitingInput();
    });
  };

  /** Once per lookup, so a host that never answers is not asked again for every character. */
  const retryIosLookup = async () => {
    if (!iosLookupFailed || !iosKeySent) return;
    iosLookupFailed = false;
    const retry = new AbortController();
    iosLookupRetry = retry;
    await findIosAppLayout(retry.signal);
    if (!retry.signal.aborted) iosLookupFailed = false;
  };

  // iOS saves a newly picked keyboard after 2 seconds, or as soon as it gets a character. So the
  // setting read before an app's first key can be old, and is right after its first character.
  const confirmIosKeyboardLayout = async () => {
    const app = unconfirmedIosApp;
    if (app === null || !iosKeySent) return;
    unconfirmedIosApp = null;
    const confirmation = new AbortController();
    iosConfirmation = confirmation;
    const layout = await readIosKeyboardLayout(confirmation.signal);
    if (layout === undefined || confirmation.signal.aborted) return;
    rememberIosAppLayout(app, layout);
    if (iosApp === app) iosKeyboardLayout = layout;
  };

  /** For input that can pick another keyboard. The setting then no longer says what the app uses. */
  const forgetUnconfirmedIosApp = () => {
    unconfirmedIosApp = null;
    iosLookupFailed = false;
    iosConfirmation?.abort();
    iosLookup?.cancel.abort();
    iosLookup = null;
    iosLookupRetry?.abort();
  };
  /** For input that can also open another app. */
  const forgetIosApp = () => {
    iosAppMayHaveChanged = canReadIosLayout;
    forgetUnconfirmedIosApp();
  };

  const connectIosInput = async () => {
    if (stopped) return;
    const session = generation;
    if (platform === "ios") {
      dropWaitingInput();
      forgetIosApp();
    }
    if (!serveSimOnly) await primeIosHelper(session);
    if (stopped || generation !== session) return;
    const ws = new WebSocket(wsUrl(`/helper/ws?device=${device}`));
    let opened = false;
    ws.binaryType = "arraybuffer";
    socket = ws;
    iosInputAdmitted = false;
    iosInputUnavailable = false;
    ws.onopen = () => {
      opened = true;
    };
    ws.onmessage = (event) => {
      if (stopped || socket !== ws) return;
      if (!(event.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(event.data);
      if (socket !== ws || stopped || bytes.length < 1) return;
      if (bytes[0] === IOS_TAG_INPUT_ADMITTED) {
        iosInputAdmitted = true;
        if (inputOpen()) iosKeyboard.reopen();
        events.onInputConnected(!iosInputUnavailable);
        return;
      }
      try {
        const payload: unknown = JSON.parse(decoder.decode(bytes.subarray(1)));
        if (bytes[0] === 0x90) {
          const reply = decodeControlReply(payload);
          if (Option.isSome(reply)) duoControl.receive(reply.value);
        } else if (bytes[0] === IOS_TAG_SCREEN_CONFIG) {
          const config = decodeScreenConfig(payload);
          if (Option.isSome(config)) {
            const wasOpen = inputOpen();
            iosInputUnavailable = config.value.inputUnavailable === true;
            if (!wasOpen && inputOpen()) iosKeyboard.reopen();
            events.onInputConnected(
              iosInputAdmitted && !iosInputUnavailable,
              iosInputUnavailable ? resolve(msg("Simulator input is unavailable")) : undefined,
            );
            const previous = screen;
            screen = config.value;
            if (screen.hingePose && screen.hingePose !== previous?.hingePose)
              rotationCursor = screen.hingePose === "laptop" ? "landscape_left" : "portrait";
            else if (screen.orientation !== previous?.orientation)
              rotationCursor = screen.orientation;
            panelSinks?.onScreen?.(screen);
            events.onScreen(screen);
            // A surface election can leave an existing decoder on the former
            // encoder description. Reopen only video to acquire the elected
            // surface's seed and codec configuration; HID and the viewer stay.
            if (
              panelSinks &&
              screen.supportsPhysicalOrientation &&
              previous &&
              screen.screenId !== previous.screenId
            )
              startDuoVideo(panelSinks);
            if (pendingOrientation) {
              const receipt = pendingOrientation;
              pendingOrientation = null;
              duoControl.receive({
                requestId: receipt.requestId,
                ok: true,
              });
            }
          }
        }
      } catch {}
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = null;
      iosInputAdmitted = false;
      duoControl.clear();
      rotationCursor = null;
      if (stopped) return;
      if (event.code === 4001)
        return fail(
          leaseEnded(
            event.reason || resolve(msg({ context: "device lease end reason" })`ended`),
            resolve,
          ),
        );
      events.onInputConnected(
        false,
        event.reason || (event.code === 1006 ? "input socket refused" : `closed ${event.code}`),
      );
      // A rejected HTTP upgrade surfaces as 1006, including an expired stream ticket.
      if (
        event.code === 1008 ||
        event.code === 4401 ||
        (event.code === 1006 && !opened && access.query.wsTicket)
      )
        return handleUnauthorized();
      scheduleRetry("input", () => void connectIosInput());
    };
    ws.onerror = () => ws.close();
  };

  /** `inputOnly` keeps a socket for input beside a WebRTC feed, so its reconnects leave video alone. */
  const connectAndroid = (inputOnly = false) => {
    if (stopped) return;
    const ws = new WebSocket(
      wsUrl(`/ws?device=${device}&${inputOnly ? "video=0" : "frame-meta=1"}`),
    );
    let opened = false;
    ws.binaryType = "arraybuffer";
    socket = ws;
    ws.onopen = () => {
      if (stopped || socket !== ws) return;
      opened = true;
      if (!inputOnly) connecting();
      events.onInputConnected(true);
    };
    ws.onmessage = (event) => {
      if (stopped || socket !== ws || inputOnly) return;
      if (typeof event.data === "string") {
        // The encoder restarts at a new size when the device rotates; the
        // next keyframe carries a fresh SPS, so the decoder is rebuilt from it.
        if (isVideoSessionMessage(event.data)) {
          closeDecoder();
          configuring = false;
          connecting();
          requestKeyframe();
        }
        return;
      }
      if (!(event.data instanceof ArrayBuffer)) return;
      const packet = parseSemuPacket(event.data);
      const needsScan =
        packet.isKey === null ||
        (packet.isKey && (!videoDecoder || videoDecoder.state !== "configured"));
      const scanned = needsScan ? scanAccessUnit(packet.data) : null;
      const isKey = packet.isKey ?? scanned?.isKey ?? false;
      if (scanned?.sps && (!videoDecoder || videoDecoder.state !== "configured")) {
        if (configuring) return;
        configuring = true;
        const epoch = decoderEpoch;
        const isCurrent = () => !stopped && socket === ws;
        void configureDecoder({ codec: avcCodecString(scanned.sps) }, isCurrent).then(
          (configured) => {
            if (!isCurrent() || epoch !== decoderEpoch) return;
            configuring = false;
            awaitingKeyframe = true;
            if (configured) requestKeyframe();
          },
        );
        return;
      }
      if (!videoDecoder || videoDecoder.state !== "configured") {
        if (!isKey) requestKeyframe();
        return;
      }
      decode(isKey, packet.data, packet.timestamp);
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = null;
      closeDecoder();
      if (stopped) return;
      events.onInputConnected(false, event.reason || `closed ${event.code}`);
      if (
        event.code === 1008 ||
        event.code === 4401 ||
        (event.code === 1006 && !opened && access.query.wsTicket)
      )
        return handleUnauthorized();
      if (!inputOnly) {
        configuring = false;
        connecting(event.reason || undefined);
      }
      // A full socket re-probes, so one failed /api read does not pin SEMU on a WebRTC host.
      scheduleRetry("input", () => (inputOnly ? connectAndroid(true) : void startAndroid()));
    };
    ws.onerror = () => ws.close();
  };

  const startAndroid = async () => {
    const session = generation;
    const settings = await probeWebRtc();
    if (stopped || generation !== session) return;
    if (settings) {
      if (typeof RTCPeerConnection === "undefined")
        return fail(resolve(msg("This browser cannot receive the device's WebRTC stream.")));
      if (!target.videoOnly) connectAndroid(true);
      void readWebRtc(settings);
    } else if (useWebCodecs) connectAndroid();
    else
      fail(resolve(msg("This browser cannot decode the Android stream (WebCodecs unavailable).")));
  };

  const start = () => {
    if (!stopped) return;
    stopped = false;
    generation++;
    configuring = false;
    iosInputAdmitted = false;
    iosInputUnavailable = false;
    connecting();
    if (serveSimOnly) {
      if (!target.videoOnly) void connectIosInput();
      if (useWebCodecs) void readIosVideo();
      else
        fail(
          resolve(msg("This browser cannot decode this device's stream (WebCodecs unavailable).")),
        );
    } else if (platform === "ios") {
      if (!target.videoOnly) void connectIosInput();
      if (useWebCodecs) void readIosVideo();
      else void startIosWithoutWebCodecs();
    } else void startAndroid();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    generation++;
    videoGeneration++;
    duoControl.clear();
    rotationCursor = null;
    for (const panel of panelClients) panel.stop();
    panelClients = [];
    panelSinks = null;
    mjpeg = false;
    mjpegIfWebRtcStalls = false;
    clearFrameTimer();
    if (videoReadTimer !== null) clearTimeout(videoReadTimer);
    videoReadTimer = null;
    releaseImage?.();
    releaseImage = null;
    mjpegImage = null;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    primeController?.abort();
    primeController = null;
    dropWaitingInput();
    forgetIosApp();
    controller?.abort();
    controller = null;
    closePeer();
    const discarded = socket;
    socket = null;
    discarded?.close();
    closeDecoder();
  };

  const inputOpen = () =>
    !stopped &&
    (!avcc || (iosInputAdmitted && !iosInputUnavailable)) &&
    socket?.readyState === WebSocket.OPEN;

  /**
   * What typing must wait for, if anything. A key that the last layout types by position goes out at
   * once, because that is also what an unknown layout sends. So people whose keyboard matches the
   * simulator's do not wait when they open another app.
   */
  const findIosLayoutFor = ({ key }: Input) => {
    const usage = key ? hidUsageForCode(key.code) : null;
    if (iosKeyboardLayout === undefined)
      return key && !isTypedText(key.key) ? null : readFirstIosLayout();
    if (iosAppMayHaveChanged) startIosLookup();
    if (!iosLookup) return null;
    const isSame =
      iosKeyboardLayout === null ||
      (key !== undefined && isTypedByPosition(key, usage, iosKeyboardLayout));
    return isSame && !iosAppsDiffer() ? null : iosLookup.done;
  };

  const runWaitingInput = (now = performance.now()) => {
    while (typingWaitsFor === null && inputTimer === null) {
      const [next] = waitingInput;
      if (!next) return;
      if (next.kind === "typing" && canReadIosLayout && inputOpen()) {
        const ready = findIosLayoutFor(next);
        if (ready) return waitForIosLayout(ready);
      }
      // Input that waited keeps the time the user left around a touch.
      const nearTouch = next.kind === "touch" || lastInput.kind === "touch";
      const gap = nearTouch ? Math.min(next.at - lastInput.at, IOS_TOUCH_GAP_MS) : 0;
      const wait = lastInput.ranAt + gap - now;
      if (wait >= 1) {
        inputTimer = setTimeout(() => {
          inputTimer = null;
          runWaitingInput();
        }, wait);
        return;
      }
      waitingInput.shift();
      // A key's release does not count, so the pause runs from when the key went down.
      if (next.kind === "typing" || next.kind === "touch")
        lastInput = { kind: next.kind, at: next.at, ranAt: now };
      next.run();
      now = performance.now();
    }
  };
  const runInOrder = (run: () => void, kind: Input["kind"] = "other", key?: KeyboardEvent) => {
    // One time for both, or slow code between them would count as a wait.
    const now = performance.now();
    waitingInput.push({ run, kind, at: now, key });
    runWaitingInput(now);
  };
  /** Runs while input is closed, so this sends nothing and only tracks which keys are held. */
  const dropWaitingInput = () => {
    typingWaitsFor = null;
    if (inputTimer !== null) clearTimeout(inputTimer);
    inputTimer = null;
    for (const { run } of waitingInput.splice(0)) run();
  };

  const sendNow = (payload: Uint8Array<ArrayBuffer> | string) => {
    if (inputOpen()) socket?.send(payload);
  };
  const send = (payload: Uint8Array<ArrayBuffer> | string, kind?: Input["kind"]) =>
    runInOrder(() => {
      forgetIosApp();
      sendNow(payload);
      if (kind === "touch" && canReadIosLayout) void readFirstIosLayout();
    }, kind);

  const iosKeyboard = createIosKeyboard((type, usage) => {
    // The app gets its layout with its first key, not when a key that sends nothing asks for it.
    if (type === "down" && iosLookup) iosLookup.hasSentKey = true;
    else if (type === "down") rememberUnconfirmedIosApp();
    if (!isModifierUsage(usage)) iosKeySent = true;
    sendNow(taggedJson(IOS_MSG_KEY, { type, usage }));
  }, inputOpen);

  // After a dead key, `keydown` can still name the bare letter. Only the typed text has the accent.
  const waitsForAccent = (event: KeyboardEvent, usage: number | null) => {
    if (isModifierUsage(usage)) return false;
    accentedKey = null;
    deadKeyBefore = deadKey;
    deadKey = event.key === "Dead" ? event : null;
    if (deadKey) {
      // A second dead key can type the first one's accent by itself.
      if (deadKeyBefore) accentedKey = event;
      return true;
    }
    // The key can be the accent and the letter together, as in "^b".
    const isNamedKey = !isTypedText(event.key);
    // Only Android can take text from an input method. iOS gets the keys, as from a real keyboard.
    const isTextFieldInput = !avcc && (event.isComposing || (event.keyCode === 229 && !isNamedKey));
    if (!isTextFieldInput && (!deadKeyBefore || isNamedKey || isKeyChord(event))) return false;
    accentedKey = event;
    return true;
  };

  const tapByPosition = (event: KeyboardEvent) => {
    const usage = hidUsageForCode(event.code);
    iosKeyboard.keyDown(event, usage, event.key, null);
    iosKeyboard.keyUp(event, usage);
  };

  // A Mac browser can leave the accent out of the typed text. A dead key the simulator has in the
  // same place then adds it there.
  const tapSimulatorDeadKey = (event: KeyboardEvent | null, character: string) => {
    if (!event || platform !== "ios" || !isMacPlatform(navigator.platform)) return;
    const usage = hidUsageForCode(event.code);
    const key = usage !== null && { usage, shift: event.shiftKey, option: event.altKey };
    if (!key || !/^[a-z ]$/i.test(character) || !iosKeyboardLayout?.isDeadKey(key)) return;
    tapByPosition(event);
  };

  const sendKeyDown = (event: KeyboardEvent, character: string) => {
    if (!avcc) {
      sendAndroidKey(event, character);
      return;
    }
    const usage = hidUsageForCode(event.code);
    iosKeySent = false;
    iosKeyboard.keyDown(event, usage, character, iosKeyboardLayout ?? null);
    // Ctrl+Space picks another keyboard, but this app keeps its own.
    if (event.code === "Space" && event.ctrlKey) forgetUnconfirmedIosApp();
    else if (isTypedText(character) && !isKeyChord(event)) {
      void retryIosLookup();
      void confirmIosKeyboardLayout();
    }
    // Spotlight opens an app with Enter and closes with Escape. Cmd shortcuts switch apps too.
    if (canReadIosLayout && (event.metaKey || event.key === "Enter" || event.key === "Escape"))
      iosAppMayHaveChanged = true;
  };

  const sendAndroidKey = (event: KeyboardEvent, character: string) => {
    if (event.key === "Escape") return send(JSON.stringify({ type: "back" }));
    const keycode = ANDROID_KEYCODE_BY_KEY[event.key];
    if (keycode !== undefined) return send(JSON.stringify({ type: "key", keycode }));
    // Firefox on Windows reports AltGr as Ctrl and Alt.
    const isShortcut = (event.ctrlKey || event.metaKey) && !event.getModifierState("AltGraph");
    if (isTypedText(character) && !isShortcut) {
      send(JSON.stringify({ type: "text", text: character }));
    }
  };

  const sendText = (text: string) => {
    if (avcc) return;
    let chunk = "";
    let chunkBytes = 0;
    let sentChunks = 0;
    for (const character of text) {
      const characterBytes = utf8ByteLength(character.codePointAt(0)!);
      if (chunkBytes + characterBytes > ANDROID_MAX_TEXT_BYTES) {
        send(JSON.stringify({ type: "text", text: chunk }));
        if (++sentChunks >= ANDROID_MAX_TEXT_CHUNKS) return;
        chunk = "";
        chunkBytes = 0;
      }
      chunk += character;
      chunkBytes += characterBytes;
    }
    if (chunk.length > 0) send(JSON.stringify({ type: "text", text: chunk }));
  };

  const rawPoint = (x: number, y: number) => {
    // serve-sim streams the raw framebuffer; rotated devices need input
    // remapped into that raw space.
    if (platform !== "ios" || !screen || screen.width > screen.height) return { x, y };
    switch (screen.orientation) {
      case "landscape_left":
        return { x: y, y: 1 - x };
      case "landscape_right":
        return { x: 1 - y, y: x };
      case "portrait_upside_down":
        return { x: 1 - x, y: 1 - y };
      default:
        return { x, y };
    }
  };

  return {
    start,
    stop,
    setMjpegImage,
    controlDuo: duoControl.enqueue,
    sendRawTouch: (phase, x, y) => {
      if (platform !== "ios") return;
      send(taggedJson(IOS_MSG_TOUCH, { type: phase, x, y }), "touch");
    },
    setDuoPanels(panels) {
      if (platform !== "ios" || target.videoOnly || stopped || panelSinks === panels) return;
      if (panels && !screen?.supportsHingeAngle) return;
      panelSinks = panels;
      videoGeneration++;
      controller?.abort();
      controller = null;
      closePeer();
      // The main feed it replaces must not time out, or fall back, under the new owner.
      mjpegIfWebRtcStalls = false;
      clearFrameTimer();
      closeDecoder();
      const retry = retryTimers.get("video");
      if (retry) clearTimeout(retry);
      retryTimers.delete("video");
      for (const panel of panelClients) panel.stop();
      panelClients = [];
      if (!panels) {
        connecting();
        if (useWebCodecs) void readIosVideo();
        else void startIosWithoutWebCodecs();
        return;
      }
      startDuoVideo(panels);
    },
    sendTouch: (phase, x, y) => {
      if (avcc) {
        send(taggedJson(IOS_MSG_TOUCH, { type: phase, ...rawPoint(x, y) }), "touch");
        return;
      }
      const action = phase === "begin" ? "down" : phase === "move" ? "move" : "up";
      send(JSON.stringify({ type: "touch", action, x, y }));
    },
    sendKey: (event, phase) => {
      const usage = hidUsageForCode(event.code);
      if (phase === "up") {
        if (!avcc) return true;
        const release = () => iosKeyboard.keyUp(event, usage);
        // A modifier can belong to a waiting tap, so only other keys go up early.
        if (isModifierUsage(usage)) runInOrder(release);
        else {
          release();
          runInOrder(release, "release");
        }
        return true;
      }
      if (phase === "press") {
        if (event.code !== accentedKey?.code) return false;
        const deadKeyEvent = deadKeyBefore;
        deadKeyBefore = null;
        runInOrder(() => {
          if (iosKeyboardLayout === null) return;
          tapSimulatorDeadKey(deadKeyEvent, event.key);
          sendKeyDown(event, event.key);
        }, "typing");
        return true;
      }
      const isLookupDue =
        ((iosAppMayHaveChanged || iosLookup !== null) && iosAppsDiffer()) ||
        waitingInput.length > 0;
      const sendsCharacters =
        platform === "ios" ? iosKeyboardLayout !== null || isLookupDue || deadKey !== null : !avcc;
      if (sendsCharacters && waitsForAccent(event, usage)) {
        // With an unknown layout, iOS makes the accent from the keys. The text cannot stand in for
        // them, because WebKit reports it before the letter's keydown and Chromium after it.
        runInOrder(() => {
          if (iosKeyboardLayout === null) tapByPosition(event);
        }, "typing");
        return false;
      }
      runInOrder(() => sendKeyDown(event, event.key), "typing", event);
      return true;
    },
    typeText: (text) => {
      if (!avcc) sendText(text);
      // Text without a dead key is from an input method, whose keys were already sent.
      else if (deadKey || accentedKey) {
        runInOrder(() => {
          if (!iosKeyboardLayout) return;
          iosKeySent = false;
          iosKeyboard.typeText(text, iosKeyboardLayout);
          void retryIosLookup();
          void confirmIosKeyboardLayout();
        }, "typing");
      }
    },
    releaseKeys: () => {
      // Mac browsers drop a pending accent when they lose focus. Others may still add it later.
      if (isMacPlatform(navigator.platform)) deadKey = null;
      // Once now for the keys that are down, and once in order for the ones that wait.
      iosKeyboard.releaseAll();
      runInOrder(iosKeyboard.releaseAll, "release");
      // The user can start another app from outside the panel.
      runInOrder(forgetIosApp);
    },
    sendText,
    pressButton: (pressed) => {
      const now = Date.now();
      const doubleHome = pressed === "home" && now - lastHomePress < HOME_DOUBLE_TAP_MS;
      lastHomePress = pressed === "home" && !doubleHome ? now : -Infinity;
      const button = doubleHome ? "appSwitcher" : pressed;
      if (avcc) {
        const name =
          button === "home"
            ? "home"
            : button === "appSwitcher" || button === "recents"
              ? "app_switcher"
              : button === "power"
                ? "lock"
                : button === "back" && platform === "android"
                  ? "back"
                  : null;
        if (name) send(taggedJson(IOS_MSG_BUTTON, { button: name }));
        return;
      }
      const type = button === "appSwitcher" ? "recents" : button;
      if (type === "home" || type === "back" || type === "recents" || type === "power") {
        send(JSON.stringify({ type }));
      }
    },
    rotate: () => {
      if (platform !== "ios") return;
      const current = screen?.supportsHingeAngle
        ? (rotationCursor ?? screen.orientation)
        : (screen?.orientation ?? "portrait");
      const next =
        IOS_ORIENTATIONS[(IOS_ORIENTATIONS.indexOf(current) + 1) % IOS_ORIENTATIONS.length]!;
      if (screen?.supportsHingeAngle) {
        rotationCursor = next;
        duoControl.enqueue({ control: "orientation", value: next });
      } else send(taggedJson(IOS_MSG_ORIENTATION, { orientation: next }));
    },
    setOrientation: (orientation) => {
      if (platform === "ios") send(taggedJson(IOS_MSG_ORIENTATION, { orientation }));
    },
  };
}
