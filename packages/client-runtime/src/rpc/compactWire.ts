import { formatBytes } from "@t3tools/shared/formatBytes";
import type { SocketFrameCodec } from "@t3tools/shared/socketFrameCodec";
import * as Effect from "effect/Effect";
import { msg, type M } from "gt-i18n";

import { utf8ByteLengthFast } from "../utf8ByteLength.ts";

// The Labs "Compact sync" switch. Each wire opt-in it covers reads this when a socket opens or a
// subscription starts, so a change applies from the next connection.
let enabled = false;
let savedRead: Promise<void> | undefined;

export const setCompactWireEnabled = (value: boolean): void => {
  enabled = value;
};

export const compactWireEnabled = (): boolean => enabled;

/**
 * Apps start connecting before their preferences are read. Sessions wait for `applied`, the app's
 * read and its `setCompactWireEnabled` call, before they open a socket, so the first one already
 * sees the saved switch. A read that fails leaves the switch off.
 */
export const waitForSavedCompactWire = (applied: Promise<unknown>): void => {
  const settled: Promise<void> = applied
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (savedRead === settled) savedRead = undefined;
    });
  savedRead = settled;
};

export const savedCompactWireApplied: Effect.Effect<void> = Effect.suspend(() => {
  const pending = savedRead;
  return pending === undefined ? Effect.void : Effect.promise(() => pending);
});

/** Counters stay local to a socket. Only a Labs reader takes a snapshot, never a render per frame. */
export function makeCompactSyncCounters() {
  let codec: SocketFrameCodec | undefined;
  let rx = 0;
  let decoded = 0;
  let tx = 0;
  let encoded = 0;
  return {
    onDecoded(mode: SocketFrameCodec, bytes: number, message: string) {
      codec = mode;
      rx += bytes;
      decoded += utf8ByteLengthFast(message);
    },
    onCompressed(raw: number, bytes: number) {
      tx += raw;
      encoded += bytes;
    },
    snapshot(native: boolean, offered: boolean, failed: boolean) {
      return { codec, rx, decoded, tx, encoded, native, offered, failed };
    },
  };
}

export type CompactSyncSnapshot = ReturnType<
  ReturnType<typeof makeCompactSyncCounters>["snapshot"]
>;

export function formatCompactSync(snapshot: CompactSyncSnapshot | undefined, m: M): string {
  if (!snapshot) return m(msg("Reconnect to apply"));
  const { codec, rx, decoded, tx, encoded, native, offered, failed } = snapshot;
  const mode =
    codec ??
    (native
      ? "permessage-deflate"
      : failed
        ? m(msg("Decoder disabled after an error"))
        : offered
          ? m(msg("Server did not select a codec"))
          : m(msg("Requesting columns over a standard WebSocket")));
  return [
    mode,
    ...(codec ? [`↓ ${formatBytes(decoded)} → ${formatBytes(rx)}`] : []),
    ...(tx ? [`↑ ${formatBytes(tx)} → ${formatBytes(encoded)}`] : []),
  ].join(" · ");
}
