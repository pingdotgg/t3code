import * as Schema from "effect/Schema";

/**
 * One piece of tunnel traffic, as the `frame` event table carries it. Every HTTP request and every
 * WebSocket is a stream; the side that opens it picks a stream number no other stream in the tunnel
 * uses, and each side numbers its own frames on a stream from 0.
 */
export interface Frame {
  readonly stream: bigint;
  readonly seq: number;
  readonly kind: number;
  readonly meta: string;
  readonly data: Uint8Array;
}

export const FrameKind = {
  /** Client to host, `meta` is a `RequestHead`; body pieces and an end follow. */
  requestHead: 1,
  requestBody: 2,
  requestEnd: 3,
  /** Host to client, `meta` is a `ResponseHead`; body pieces and an end follow. */
  responseHead: 4,
  responseBody: 5,
  responseEnd: 6,
  /** Client to host, `meta` is a `SocketOpen`; the host answers `socketOpened` or `reset`. */
  socketOpen: 7,
  socketOpened: 8,
  /** Either way, `meta` is a `SocketMessageMeta`. */
  socketMessage: 9,
  /** Either way, `meta` is a `SocketClose`. */
  socketClose: 10,
  /** Either way: the stream failed and both sides drop it. `meta` is a short reason. */
  reset: 11,
} as const;

const Headers = Schema.Record(Schema.String, Schema.String);

export const RequestHead = Schema.fromJsonString(
  Schema.Struct({ method: Schema.String, path: Schema.String, headers: Headers }),
);

export const ResponseHead = Schema.fromJsonString(
  Schema.Struct({ status: Schema.Number, headers: Headers }),
);

export const SocketOpen = Schema.fromJsonString(
  Schema.Struct({ path: Schema.String, headers: Headers, protocols: Schema.Array(Schema.String) }),
);

export const SocketClose = Schema.fromJsonString(
  Schema.Struct({ code: Schema.Number, reason: Schema.String }),
);

/** A message larger than one piece is sent as `more` pieces followed by its last piece. */
export const SocketMessageMeta = Schema.Literals(["text", "binary", "more"]);

/** Big enough to reach full speed, small enough that one large message never blocks the rest. */
export const PIECE_BYTES = 256 * 1024;

export const splitPieces = (data: Uint8Array): ReadonlyArray<Uint8Array> => {
  if (data.byteLength <= PIECE_BYTES) return [data];
  const pieces: Array<Uint8Array> = [];
  for (let offset = 0; offset < data.byteLength; offset += PIECE_BYTES) {
    pieces.push(data.subarray(offset, offset + PIECE_BYTES));
  }
  return pieces;
};

export const joinPieces = (pieces: ReadonlyArray<Uint8Array>): Uint8Array => {
  if (pieces.length === 1 && pieces[0] !== undefined) return pieces[0];
  const joined = new Uint8Array(pieces.reduce((total, piece) => total + piece.byteLength, 0));
  let offset = 0;
  for (const piece of pieces) {
    joined.set(piece, offset);
    offset += piece.byteLength;
  }
  return joined;
};

/** Hands back each stream's frames in `seq` order, since SpacetimeDB does not promise one. */
export const makeReorderer = () => {
  const streams = new Map<bigint, { next: number; early: Map<number, Frame> }>();
  return {
    accept: (frame: Frame): ReadonlyArray<Frame> => {
      let state = streams.get(frame.stream);
      if (state === undefined) {
        state = { next: 0, early: new Map() };
        streams.set(frame.stream, state);
      }
      if (frame.seq !== state.next) {
        if (frame.seq > state.next) state.early.set(frame.seq, frame);
        return [];
      }
      const ready = [frame];
      state.next += 1;
      for (let next = state.early.get(state.next); next; next = state.early.get(state.next)) {
        state.early.delete(state.next);
        ready.push(next);
        state.next += 1;
      }
      return ready;
    },
    forget: (stream: bigint) => {
      streams.delete(stream);
    },
  };
};

/**
 * The origin a client addresses through a tunnel. The host sends it as `Host`, so the server checks
 * signed requests against the same URL the client signed. `.invalid` never resolves, so nothing
 * reaches this origin except through the tunnel.
 */
export const tunnelOrigin = (database: string) => `https://${database}${TUNNEL_HOST_SUFFIX}`;

export const TUNNEL_HOST_SUFFIX = ".tunnel.invalid";

const LINK_SERVER_PARAM = "spacetime";
const LINK_TOKEN_PARAM = "spacetimeToken";

/**
 * Adds a tunnel's SpacetimeDB server and client token to a pairing link for its tunnel origin, in
 * the fragment so they never leave the device that opens it.
 */
export const withTunnelAccess = (
  pairingUrl: string,
  access: { readonly server: string; readonly token: string },
) => {
  const url = new URL(pairingUrl);
  const params = new URLSearchParams(url.hash.slice(1));
  params.set(LINK_SERVER_PARAM, access.server);
  params.set(LINK_TOKEN_PARAM, access.token);
  url.hash = params.toString();
  return url.toString();
};

/** Reads what `withTunnelAccess` added, if this is a pairing link for a tunnel origin. */
export const readTunnelAccess = (url: URL) => {
  const database = tunnelDatabase(url.hostname);
  const params = new URLSearchParams(url.hash.slice(1));
  const server = params.get(LINK_SERVER_PARAM);
  const token = params.get(LINK_TOKEN_PARAM);
  if (database === undefined || !server || !token) return undefined;
  return { database, server, token };
};

/** The tunnel database a hostname addresses, if it is a tunnel origin's. */
export const tunnelDatabase = (hostname: string): string | undefined =>
  hostname.endsWith(TUNNEL_HOST_SUFFIX) && hostname.length > TUNNEL_HOST_SUFFIX.length
    ? hostname.slice(0, -TUNNEL_HOST_SUFFIX.length)
    : undefined;

/**
 * The control channel. The relay sends a host requests through the host's control database, each
 * as one `requestHead` frame whose data is the whole body, and the host posts its reply back to
 * the relay at `CONTROL_REPLY_PATH/<id>`, the id coming from the `CONTROL_REPLY_HEADER` header.
 */
export const CONTROL_REPLY_PATH = "/v1/spacetime-tunnels/replies";
export const CONTROL_REPLY_HEADER = "x-t3-relay-reply";

export const ControlReply = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Int,
    contentType: Schema.optional(Schema.String),
    body: Schema.String,
  }),
);
export type ControlReply = typeof ControlReply.Type;

/** Asks the host to serve a tunnel database; the host answers once it is listening there. */
export const SERVE_TUNNEL_PATH = "/api/t3-connect/spacetime/serve";
export const ServeTunnelRequest = Schema.fromJsonString(Schema.Struct({ database: Schema.String }));
