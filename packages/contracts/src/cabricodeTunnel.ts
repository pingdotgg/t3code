/**
 * Reverse tunnel frames, one per binary message: `uint8 type | uint32 streamId (BE) | payload`. Body
 * bytes travel raw, other payloads are JSON. Only the cloud opens streams, so ids never collide.
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const CABRICODE_TUNNEL_CONNECT_PATH = "/v1/tunnel/connect";
/** Carries the signed `CabriCodeTunnelConnectProofPayload` beside the environment credential. */
export const CABRICODE_TUNNEL_PROOF_HEADER = "x-cabricode-tunnel-proof";
export const CABRICODE_TUNNEL_PROOF_TYP = "cabricode-tunnel-connect+jwt";

/** Senders split bodies and messages into chunks this size, so streams interleave fairly. */
export const CABRICODE_TUNNEL_CHUNK_BYTES = 64 * 1024;
/** Larger frames are a protocol error. Leaves room for large request headers. */
export const CABRICODE_TUNNEL_MAX_FRAME_BYTES = 256 * 1024;
/**
 * Body bytes each side may send on a new stream before the receiver grants more with `window`.
 * Only `http.chunk` and `ws.frame` data counts, so control frames never wait for credit.
 */
export const CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES = 256 * 1024;

/** The largest message of a proxied WebSocket. Each end holds a whole one in memory. */
export const CABRICODE_TUNNEL_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** WebSocket close codes of the tunnel connection itself, and what the host does about each. */
export const CABRICODE_TUNNEL_CLOSE = {
  /** The peer broke the frame protocol: reconnect with backoff. */
  protocolError: 4400,
  /** The environment was unlinked, or its owner suspended: stop. */
  revoked: 4403,
  /** A connector with an equal or newer generation took over: back off for minutes. */
  superseded: 4409,
  /** The org is suspended, which can be undone: keep the link and retry slowly. */
  suspended: 4423,
  /** The cloud is shutting down: reconnect with jitter. */
  restarting: 4503,
} as const;

/** Signed by the environment's pinned Ed25519 key to claim one tunnel allocation. */
export const CabriCodeTunnelConnectProofPayload = Schema.Struct({
  iss: TrimmedNonEmptyString,
  aud: TrimmedNonEmptyString,
  sub: TrimmedNonEmptyString,
  jti: TrimmedNonEmptyString,
  iat: Schema.Int,
  exp: Schema.Int,
  environmentId: EnvironmentId,
  tunnelId: TrimmedNonEmptyString,
  /** Allocation generation; the cloud refuses any other than its current one. */
  generation: NonNegativeInt,
  /** Unpadded base64url SHA-256 of the whole connector token. */
  connectorTokenHash: TrimmedNonEmptyString,
});
export type CabriCodeTunnelConnectProofPayload = typeof CabriCodeTunnelConnectProofPayload.Type;

const CONNECTOR_TOKEN = /^cctun_([1-9][0-9]*)_[A-Za-z0-9_-]+$/;

/**
 * The allocation generation a `connectorToken` was minted for. The token carries it because the
 * relay's runtime config has no field for it; null means the token is not one of ours.
 */
export function cabriCodeConnectorTokenGeneration(connectorToken: string): number | null {
  const generation = CONNECTOR_TOKEN.exec(connectorToken)?.[1];
  return generation === undefined ? null : Number(generation);
}

/**
 * An absolute path with its query. The host resolves it against its loopback origin, and URL
 * parsers read `//host`, `/\host` and paths with stripped control characters as another origin.
 */
export const CabriCodeTunnelPath = Schema.String.check(
  Schema.isPattern(/^\/(?![/\\])[\x21-\x7e]*$/),
);

/** Pairs rather than a record, so repeated headers such as `set-cookie` survive in order. */
const Headers = Schema.Array(
  Schema.Tuple([
    Schema.String.check(Schema.isPattern(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/)),
    // Latin-1 only: written as such, a code point like U+010A would turn into a line feed.
    Schema.String.check(Schema.isPattern(/^[\t\x20-\x7e\x80-\xff]*$/)),
  ]),
);

const HttpOpen = Schema.Struct({
  method: Schema.String.check(Schema.isPattern(/^[A-Z]+$/)),
  path: CabriCodeTunnelPath,
  headers: Headers,
});
const HttpResponse = Schema.Struct({
  status: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 })),
  headers: Headers,
});
const HttpAbort = Schema.Struct({
  /** `origin_unreachable` is a failed loopback dial, which the proxy answers with 502. */
  code: Schema.Literals(["canceled", "origin_unreachable", "timed_out", "internal_error"]),
});
const WsOpen = Schema.Struct({
  path: CabriCodeTunnelPath,
  headers: Headers,
  protocols: Schema.Array(Schema.String),
});
const WsOpened = Schema.Struct({ protocol: Schema.NullOr(Schema.String) });
const WsClose = Schema.Struct({
  code: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 4999 })),
  reason: Schema.String,
});

const MAX_CLOSE_REASON_BYTES = 123;

/**
 * The close to send on for one that was received. `ws` throws on codes that may not be sent and on
 * longer reasons, which would leave the socket open. 1005 reports a normal close without a code.
 */
export function sendableCabriCodeTunnelClose(
  code: number,
  reason: string,
): readonly [code: number, reason: string] {
  const sendable =
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999);
  const bytes = textEncoder.encode(reason);
  let end = Math.min(bytes.byteLength, MAX_CLOSE_REASON_BYTES);
  // Back to the start of a character that the limit would split.
  while (end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return [
    sendable ? code : code === 1005 ? 1000 : 1011,
    textDecoder.decode(bytes.subarray(0, end)),
  ];
}

const Welcome = Schema.Struct({
  /** The public hostname this connector now serves. */
  hostname: TrimmedNonEmptyString,
  /** The cloud pings this often; a host that hears nothing for two intervals reconnects. */
  heartbeatMs: PositiveInt,
  maxFrameBytes: PositiveInt,
  initialWindowBytes: PositiveInt,
});

const jsonCodec = <S extends Schema.ConstraintCodec<object, unknown>>(schema: S) => {
  const json = Schema.fromJsonString(schema);
  // Frames pick a codec by their type, so the payload types cannot be correlated here.
  const decode: (input: unknown) => Result.Result<object, Schema.SchemaError> =
    Schema.decodeUnknownResult(json);
  return {
    decode,
    // Drops the envelope fields, so a whole frame can be passed in.
    encode: Schema.encodeUnknownResult(json),
  };
};

const JSON_PAYLOADS = {
  "http.open": jsonCodec(HttpOpen),
  "http.response": jsonCodec(HttpResponse),
  "http.abort": jsonCodec(HttpAbort),
  "ws.open": jsonCodec(WsOpen),
  "ws.opened": jsonCodec(WsOpened),
  "ws.close": jsonCodec(WsClose),
  welcome: jsonCodec(Welcome),
};

interface Stream<Type extends string> {
  readonly type: Type;
  readonly streamId: number;
}

/**
 * `http.end` finishes the sender's body and `http.abort` cancels the stream both ways. A host whose
 * origin refuses an upgrade answers `ws.open` with `http.response` instead of `ws.opened`.
 */
export type CabriCodeTunnelFrame =
  | (Stream<"http.open"> & typeof HttpOpen.Type)
  | (Stream<"http.response"> & typeof HttpResponse.Type)
  | (Stream<"http.chunk"> & { readonly data: Uint8Array })
  | Stream<"http.end">
  | (Stream<"http.abort"> & typeof HttpAbort.Type)
  | (Stream<"ws.open"> & typeof WsOpen.Type)
  | (Stream<"ws.opened"> & typeof WsOpened.Type)
  | (Stream<"ws.frame"> & {
      readonly binary: boolean;
      /** False while more of the same message follows. */
      readonly final: boolean;
      readonly data: Uint8Array;
    })
  | (Stream<"ws.close"> & typeof WsClose.Type)
  /** Grants the receiver of this frame `credit` more body bytes on the stream. */
  | (Stream<"window"> & { readonly credit: number })
  /** The cloud's first frame on every accepted connection. */
  | ({ readonly type: "welcome" } & typeof Welcome.Type)
  | { readonly type: "ping" | "pong" };

export class CabriCodeTunnelFrameError extends Schema.TaggedError<CabriCodeTunnelFrameError>()(
  "CabriCodeTunnelFrameError",
  {
    reason: Schema.Literals([
      "truncated",
      "too_large",
      "unknown_type",
      "invalid_stream_id",
      "invalid_payload",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Invalid CabriCode tunnel frame: ${this.reason}`;
  }
}

// Wire values: append only, never renumber.
const TYPE_CODES = {
  "http.open": 1,
  "http.response": 2,
  "http.chunk": 3,
  "http.end": 4,
  "http.abort": 5,
  "ws.open": 6,
  "ws.opened": 7,
  "ws.frame": 8,
  "ws.close": 9,
  ping: 10,
  pong: 11,
  welcome: 12,
  window: 13,
} as const satisfies Record<CabriCodeTunnelFrame["type"], number>;
const TYPES = new Map<number, CabriCodeTunnelFrame["type"]>(
  Object.entries(TYPE_CODES).map(([type, code]) => [code, type as CabriCodeTunnelFrame["type"]]),
);

const HEADER_BYTES = 5;
const MAX_UINT32 = 0xffff_ffff;
const WS_BINARY = 1;
const WS_FINAL = 2;
const EMPTY = new Uint8Array();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const fail = (reason: CabriCodeTunnelFrameError["reason"], cause?: unknown) =>
  Result.fail(new CabriCodeTunnelFrameError({ reason, cause }));
const invalidPayload = (cause: unknown) =>
  new CabriCodeTunnelFrameError({ reason: "invalid_payload", cause });

const isValidStreamId = (type: CabriCodeTunnelFrame["type"], streamId: number) =>
  type === "ping" || type === "pong" || type === "welcome"
    ? streamId === 0
    : Number.isInteger(streamId) && streamId > 0 && streamId <= MAX_UINT32;

const isValidCredit = (credit: number) =>
  Number.isInteger(credit) && credit > 0 && credit <= MAX_UINT32;

const encodePayload = (
  frame: CabriCodeTunnelFrame,
): Result.Result<Uint8Array, CabriCodeTunnelFrameError> => {
  switch (frame.type) {
    case "ping":
    case "pong":
    case "http.end":
      return Result.succeed(EMPTY);
    case "http.chunk":
      return Result.succeed(frame.data);
    case "window": {
      if (!isValidCredit(frame.credit)) return fail("invalid_payload");
      const payload = new Uint8Array(4);
      new DataView(payload.buffer).setUint32(0, frame.credit);
      return Result.succeed(payload);
    }
    case "ws.frame": {
      const payload = new Uint8Array(1 + frame.data.byteLength);
      payload[0] = (frame.binary ? WS_BINARY : 0) | (frame.final ? WS_FINAL : 0);
      payload.set(frame.data, 1);
      return Result.succeed(payload);
    }
    default:
      return Result.mapBoth(JSON_PAYLOADS[frame.type].encode(frame), {
        onFailure: invalidPayload,
        onSuccess: (json) => textEncoder.encode(json),
      });
  }
};

export function encodeCabriCodeTunnelFrame(
  frame: CabriCodeTunnelFrame,
): Result.Result<Uint8Array, CabriCodeTunnelFrameError> {
  const streamId = "streamId" in frame ? frame.streamId : 0;
  if (!isValidStreamId(frame.type, streamId)) return fail("invalid_stream_id");
  return Result.flatMap(encodePayload(frame), (payload) => {
    const size = HEADER_BYTES + payload.byteLength;
    if (size > CABRICODE_TUNNEL_MAX_FRAME_BYTES) return fail("too_large");
    const bytes = new Uint8Array(size);
    bytes[0] = TYPE_CODES[frame.type];
    new DataView(bytes.buffer).setUint32(1, streamId);
    bytes.set(payload, HEADER_BYTES);
    return Result.succeed(bytes);
  });
}

/** Body bytes in the result are a view into `bytes`: copy them to keep them past its reuse. */
export function decodeCabriCodeTunnelFrame(
  bytes: Uint8Array,
): Result.Result<CabriCodeTunnelFrame, CabriCodeTunnelFrameError> {
  if (bytes.byteLength > CABRICODE_TUNNEL_MAX_FRAME_BYTES) return fail("too_large");
  if (bytes.byteLength < HEADER_BYTES) return fail("truncated");
  const type = TYPES.get(bytes[0]!);
  if (type === undefined) return fail("unknown_type");
  const streamId = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
  if (!isValidStreamId(type, streamId)) return fail("invalid_stream_id");
  const payload = bytes.subarray(HEADER_BYTES);
  switch (type) {
    case "ping":
    case "pong":
      return payload.byteLength === 0 ? Result.succeed({ type }) : fail("invalid_payload");
    case "http.end":
      return payload.byteLength === 0
        ? Result.succeed({ type, streamId })
        : fail("invalid_payload");
    case "http.chunk":
      return Result.succeed({ type, streamId, data: payload });
    case "window": {
      if (payload.byteLength !== 4) return fail("invalid_payload");
      const credit = new DataView(payload.buffer, payload.byteOffset).getUint32(0);
      return isValidCredit(credit)
        ? Result.succeed({ type, streamId, credit })
        : fail("invalid_payload");
    }
    case "ws.frame": {
      const flags = payload[0];
      if (flags === undefined) return fail("truncated");
      if ((flags & ~(WS_BINARY | WS_FINAL)) !== 0) return fail("invalid_payload");
      return Result.succeed({
        type,
        streamId,
        binary: (flags & WS_BINARY) !== 0,
        final: (flags & WS_FINAL) !== 0,
        data: payload.subarray(1),
      });
    }
    default:
      return Result.try({ try: () => textDecoder.decode(payload), catch: invalidPayload }).pipe(
        Result.flatMap((json) =>
          Result.mapError(
            Result.map(
              JSON_PAYLOADS[type].decode(json),
              (value) =>
                (type === "welcome"
                  ? { type, ...value }
                  : { type, streamId, ...value }) as CabriCodeTunnelFrame,
            ),
            invalidPayload,
          ),
        ),
      );
  }
}
