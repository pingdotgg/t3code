// oxlint-disable effecttsgo/node-builtin-import -- Runs inside the SDK's promise-based action writer.
import type { Run, SDKUserMessage } from "@cursor/sdk";
import * as NodeCrypto from "node:crypto";

// `Run.steer` takes only text. The @cursor/sdk patch asks this hook for images and converts them
// as `agent.send` does. It reads the hook before it first awaits, so no other call can see it.
const STEER_IMAGES_HOOK = Symbol.for("@cursor/sdk.steerImages");
// The patch awaits this hook before it writes each action to a run's stream.
const STEER_ACTION_HOOK = Symbol.for("@cursor/sdk.steerAction");

interface Oneof<Value> {
  readonly case?: string | undefined;
  readonly value?: Value | undefined;
}

interface SdkSelectedImage {
  dataOrBlobId: { readonly case: string; readonly value: Uint8Array };
}

interface SdkUserMessage {
  readonly messageId: string;
  readonly selectedContext?: { readonly selectedImages: Array<SdkSelectedImage> } | undefined;
}

interface SdkConversationAction {
  readonly action: Oneof<{
    readonly injectionId: string;
    readonly payload: Oneof<{ readonly userMessage?: SdkUserMessage | undefined }>;
  }>;
}

interface SdkUpdate {
  readonly userMessage?: SdkUserMessage | undefined;
  readonly injectionId?: string;
  readonly state?: { readonly state: Oneof<unknown> } | undefined;
}

interface SdkServerMessage {
  readonly message: Oneof<{ readonly message?: Oneof<SdkUpdate> | undefined }>;
}

/** The SDK cuts a stream that delivers no whole message, or only heartbeats, for too long. */
interface SdkStallDetector {
  readonly disposed: boolean;
  thresholdMs: number;
  heartbeatOnlyThresholdMs: number;
  timer: NodeJS.Timeout | undefined;
  heartbeatOnlyTimer: NodeJS.Timeout | undefined;
  startTimer: () => void;
  startHeartbeatOnlyTimer: () => void;
  /** Added by the patch: sees each inbound message except heartbeats. */
  __t3in?: ((message: SdkServerMessage) => void) | undefined;
}

interface SdkStream {
  readonly detector: SdkStallDetector;
  /** Outlives reconnects. The patch adds `__t3ack()` to the 15 s a steer waits for its receipt. */
  readonly manager: { __t3ack?: (() => number) | undefined };
  readonly storeBlob: (id: Uint8Array, data: Uint8Array) => Promise<void>;
}

// The rate the SDK itself allows for large uploads.
const SLOW_LINK_BYTES_PER_SECOND = 128 * 1024;

interface Allowance {
  extraMs: number;
  /** Image steers the backend has not appended yet, by injection id. */
  readonly pending: Map<string, { readonly messageId: string; readonly extraMs: number }>;
  /** The share of image steers appended since the last checkpoint. */
  appendedMs: number;
}
const allowances = new WeakMap<SdkStallDetector, Allowance>();

function shiftThresholds(detector: SdkStallDetector, deltaMs: number) {
  detector.thresholdMs += deltaMs;
  detector.heartbeatOnlyThresholdMs += deltaMs;
  // Pending checks were scheduled for the old thresholds.
  clearTimeout(detector.timer);
  clearTimeout(detector.heartbeatOnlyTimer);
  detector.timer = undefined;
  detector.heartbeatOnlyTimer = undefined;
  detector.startTimer();
  detector.startHeartbeatOnlyTimer();
}

function trackAllowance({ detector, manager }: SdkStream) {
  const allowance: Allowance = { extraMs: 0, pending: new Map(), appendedMs: 0 };
  const { pending } = allowance;
  const release = (ms: number) => {
    if (ms === 0) return;
    allowance.extraMs -= ms;
    shiftThresholds(detector, -ms);
    if (allowance.extraMs > 0) return;
    allowances.delete(detector);
    detector.__t3in = undefined;
    manager.__t3ack = undefined;
  };
  allowances.set(detector, allowance);
  manager.__t3ack = () => (detector.disposed ? 0 : allowance.extraMs);
  detector.__t3in = ({ message }) => {
    if (message.case === "conversationCheckpointUpdate") {
      release(allowance.appendedMs);
      allowance.appendedMs = 0;
      return;
    }
    if (message.case !== "interactionUpdate") return;
    const update = message.value?.message;
    if (update?.case === "userMessageAppended") {
      for (const [injectionId, { messageId, extraMs }] of pending) {
        if (messageId !== update.value?.userMessage?.messageId) continue;
        pending.delete(injectionId);
        allowance.appendedMs += extraMs;
      }
    } else if (update?.case === "contextInjectionState" && update.value !== undefined) {
      // Anything but these two declines the steer, so no frame follows for it.
      const state = update.value.state?.state.case;
      const injectionId = update.value.injectionId ?? "";
      const declined =
        state === "queued" || state === "delivered" ? undefined : pending.get(injectionId);
      if (declined === undefined) return;
      pending.delete(injectionId);
      release(declined.extraMs);
    }
  };
  return allowance;
}

/**
 * Before it saves a steered message, the backend can send that message's images back hex-encoded
 * in one frame, which holds up everything behind it. Until the checkpoint after that message,
 * give the stream and later steers' receipts time for the frame to arrive.
 */
function allowImageTransfer(
  stream: SdkStream,
  injectionId: string,
  messageId: string,
  bytes: number,
) {
  if (stream.detector.thresholdMs <= 0) return;
  const allowance = allowances.get(stream.detector) ?? trackAllowance(stream);
  const extraMs = Math.ceil(((2 * bytes) / SLOW_LINK_BYTES_PER_SECOND) * 1000);
  allowance.extraMs += extraMs;
  allowance.pending.set(injectionId, { messageId, extraMs });
  shiftThresholds(stream.detector, extraMs);
}

/**
 * Sends steered images as blobs the backend fetches. Inline images come back twice over the
 * stream, and one message over 50 MB ends the run. An image that cannot be stored stays inline.
 */
async function prepareSteerAction({ action }: SdkConversationAction, stream: SdkStream) {
  if (action.case !== "injectContextAction" || action.value === undefined) return;
  const userMessage = action.value.payload.value?.userMessage;
  if (userMessage === undefined) return;
  let bytes = 0;
  for (const image of userMessage.selectedContext?.selectedImages ?? []) {
    if (image.dataOrBlobId.case !== "data") continue;
    const data = image.dataOrBlobId.value;
    bytes += data.byteLength;
    const id = new Uint8Array(NodeCrypto.createHash("sha256").update(data).digest());
    try {
      await stream.storeBlob(id, data);
      image.dataOrBlobId = { case: "blobId", value: id };
    } catch {}
  }
  if (bytes > 0) {
    allowImageTransfer(stream, action.value.injectionId, userMessage.messageId, bytes);
  }
}

/** Calls `Run.steer` with images attached to the steered message. */
export function steerWithImages(run: Run, text: string, images: SDKUserMessage["images"]) {
  if (run.steer === undefined) return Promise.resolve("revert_to_followup" as const);
  if (images === undefined || images.length === 0) return run.steer(text);
  const hooks = globalThis as Record<symbol, unknown>;
  hooks[STEER_ACTION_HOOK] = prepareSteerAction;
  hooks[STEER_IMAGES_HOOK] = (convert: (message: SDKUserMessage) => unknown) =>
    convert({ text, images });
  try {
    return run.steer(text);
  } finally {
    delete hooks[STEER_IMAGES_HOOK];
  }
}
