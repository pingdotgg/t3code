// Escapes grow a string past its UTF-8 length: newlines double, control characters and lone surrogates take six bytes.
const JSON_STRING_ESCAPE = /["\\\u0000-\u001f]/;

export function jsonStringBytes(value: string): number {
  const len = value.length;
  // Short strings (object keys, IDs, statuses) avoid regex + native Buffer.byteLength FFI overhead;
  // longer payloads use V8's SIMD-accelerated regex/Buffer/JSON.stringify paths.
  if (len <= 64) {
    let bytes = 2;
    for (let i = 0; i < len; i += 1) {
      const code = value.charCodeAt(i);
      if (code >= 0x20 && code <= 0x7f) {
        bytes += code === 0x22 || code === 0x5c ? 2 : 1;
      } else if (code < 0x20) {
        bytes +=
          code === 0x0a || code === 0x0d || code === 0x09 || code === 0x08 || code === 0x0c ? 2 : 6;
      } else if (code < 0x800) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdfff) {
        if (code <= 0xdbff && i + 1 < len) {
          const next = value.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            bytes += 4;
            i += 1;
            continue;
          }
        }
        bytes += 6;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }
  return JSON_STRING_ESCAPE.test(value) || !value.isWellFormed()
    ? Buffer.byteLength(JSON.stringify(value))
    : 2 + Buffer.byteLength(value);
}

// Only snapshots from the same append-only buffer share a source. A replacement
// starts a new buffer, even if its text happens to have the same length.
export interface StreamingTextSnapshot {
  readonly source: object;
  readonly text: string;
  readonly delta: string;
  readonly jsonBytes: number;
  readonly endsHigh: boolean;
}

function extend(
  previous: StreamingTextSnapshot,
  delta: string,
  text = previous.text + delta,
): StreamingTextSnapshot {
  if (delta.length === 0) return previous;
  const first = delta.charCodeAt(0);
  const last = delta.charCodeAt(delta.length - 1);
  // JSON escapes each lone surrogate as six bytes. Together they encode as four.
  const joined = previous.endsHigh && first >= 0xdc00 && first <= 0xdfff;
  return {
    source: previous.source,
    text,
    delta,
    jsonBytes: previous.jsonBytes + jsonStringBytes(delta) - 2 - (joined ? 8 : 0),
    endsHigh: last >= 0xd800 && last <= 0xdbff,
  };
}

export function makeStreamingText(initial = "") {
  let current: StreamingTextSnapshot = {
    source: {},
    text: "",
    delta: "",
    jsonBytes: 2,
    endsHigh: false,
  };
  let pending = initial;
  let text = initial;
  return {
    get text() {
      return text;
    },
    append(delta: string) {
      pending += delta;
      text += delta;
    },
    snapshot() {
      current = extend(current, pending, text);
      pending = "";
      return current;
    },
  };
}

// Paragraph delivery can stop before the provider's latest snapshot.
export function streamingTextPrefix(
  snapshot: StreamingTextSnapshot,
  end: number,
  delivered: StreamingTextSnapshot | undefined,
) {
  if (end === snapshot.text.length) return snapshot;
  const base =
    delivered?.source === snapshot.source && delivered.text.length <= end
      ? delivered
      : { source: snapshot.source, text: "", delta: "", jsonBytes: 2, endsHigh: false };
  return extend(base, snapshot.text.slice(base.text.length, end));
}

// Payload identity survives fan-out, but neither persistence nor the wire carries hints.
const snapshots = new WeakMap<object, StreamingTextSnapshot>();

export function trackStreamingText<const T extends object>(
  payload: T,
  snapshot: StreamingTextSnapshot | undefined,
): T {
  if (
    snapshot &&
    (("text" in payload && payload.text === snapshot.text) ||
      ("markdown" in payload && payload.markdown === snapshot.text))
  ) {
    snapshots.set(payload, snapshot);
  }
  return payload;
}

export function streamingTextOf(payload: object) {
  return snapshots.get(payload);
}
