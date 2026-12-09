import { T2Platform } from "app-t2platform";

let instance: T2Platform | undefined;

/** The app's native platform module, created on first use. */
export function t2Platform(): T2Platform {
  instance ??= new T2Platform();
  return instance;
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer
    : bytes.slice().buffer;
}

/** A v4 UUID from the platform CSPRNG. */
export function randomUUID(): `${string}-${string}-${string}-${string}-${string}` {
  const bytes = new Uint8Array(t2Platform().randomBytes(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const clipboardWriteListeners = new Set<() => void>();

/** Subscribes to clipboard writes so pending async copies can cancel before overwriting newer ones. */
export function subscribeClipboardWriteStart(listener: () => void): () => void {
  clipboardWriteListeners.add(listener);
  return () => {
    clipboardWriteListeners.delete(listener);
  };
}

export function notifyClipboardWriteStart(): void {
  for (const listener of clipboardWriteListeners) {
    listener();
  }
}

/** Copies `text` with a success haptic, like apps/mobile's copyTextWithHaptic. */
export function copyText(text: string): void {
  notifyClipboardWriteStart();
  t2Platform().copyText(text);
}

/** Opens a web link in Safari (or the app that claims it). */
export function openUrl(url: string): void {
  void t2Platform().openURL(url);
}
