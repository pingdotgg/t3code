import { WsRpcGroup } from "@t3tools/contracts";
import type { FakeHost, FakeWebSocket } from "@t3tools/client-runtime/testkit/FakeHost";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Rpc, RpcGroup } from "effect/rpc";
import { RpcSchema } from "effect/rpc";
import * as Deferred from "effect/Deferred";

type WsRpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;
export type WsTag = WsRpcs["_tag"];
type RpcOf<T extends WsTag> = Rpc.ExtractTag<WsRpcs, T>;
export type WsPayload<T extends WsTag> = Rpc.Payload<RpcOf<T>>;
export type WsSuccess<T extends WsTag> = Rpc.Success<RpcOf<T>>;
export type WsChunk<T extends WsTag> = Rpc.SuccessChunk<RpcOf<T>>;
export type WsError<T extends WsTag> = Rpc.Error<RpcOf<T>>;

const compiled = new Map<string, ReturnType<typeof compile>>();

// Compiled once per method: every Play answers the same methods.
const codecs = (tag: string) => {
  let codec = compiled.get(tag);
  if (codec === undefined) {
    codec = compile(tag);
    compiled.set(tag, codec);
  }
  return codec;
};

const compile = (tag: string) => {
  const rpc = WsRpcGroup.requests.get(tag);
  if (rpc === undefined) throw new Error(`Unknown RPC ${tag}`);
  const success: Schema.Top = RpcSchema.isStreamSchema(rpc.successSchema)
    ? rpc.successSchema.success
    : rpc.successSchema;
  const json = (schema: Schema.Top) =>
    Schema.toCodecJson(schema) as unknown as Schema.Codec<unknown, unknown>;
  const encode = (schema: Schema.Top) => {
    const run = Schema.encodeUnknownSync(json(schema));
    return (value: unknown) => run(value);
  };
  return {
    decodePayload: Schema.decodeUnknownSync(json(rpc.payloadSchema)),
    encodeSuccess: encode(success),
    encodeError: encode(rpc.errorSchema),
  };
};

/**
 * Answers a unary RPC on `host` and returns the payloads it was sent, in order. A reply that
 * fails answers with that error, as the server's declared failure.
 */
export const answer = <T extends WsTag>(
  host: FakeHost,
  tag: T,
  reply: (payload: WsPayload<T>) => WsSuccess<T> | Effect.Effect<WsSuccess<T>, WsError<T>>,
): Array<WsPayload<T>> => {
  const { decodePayload, encodeSuccess, encodeError } = codecs(tag);
  const received: Array<WsPayload<T>> = [];
  host.setRpcHandler(tag, ({ socket, request }) => {
    const payload = decodePayload(request.payload) as WsPayload<T>;
    received.push(payload);
    const result = reply(payload);
    return (Effect.isEffect(result) ? result : Effect.succeed(result)).pipe(
      Effect.match({
        onSuccess: (value) => socket.sendExitSuccess(request.id, encodeSuccess(value)),
        onFailure: (error) => socket.sendExitFail(request.id, encodeError(error)),
      }),
    );
  });
  return received;
};

/** Fails a unary RPC on `host` with one of its declared errors. */
export const reject = <T extends WsTag>(host: FakeHost, tag: T, error: unknown) => {
  const { encodeError } = codecs(tag);
  host.setRpcHandler(tag, ({ socket, request }) =>
    Effect.sync(() => socket.sendExitFail(request.id, encodeError(error))),
  );
};

export interface WsSubscription<T extends WsTag> {
  readonly payloads: ReadonlyArray<WsPayload<T>>;
  /** Sends `items` to every open subscription. */
  readonly push: (...items: ReadonlyArray<WsChunk<T>>) => void;
}

/** Holds a streaming RPC's subscriptions open, sending `initial` to each as it opens. */
export const subscription = <T extends WsTag>(
  host: FakeHost,
  tag: T,
  initial: (payload: WsPayload<T>) => ReadonlyArray<WsChunk<T>> = () => [],
): WsSubscription<T> => {
  const { decodePayload, encodeSuccess } = codecs(tag);
  const payloads: Array<WsPayload<T>> = [];
  const open = new Set<{ readonly socket: FakeWebSocket; readonly id: string | number }>();
  host.setRpcHandler(tag, ({ socket, request, interrupted }) => {
    const payload = decodePayload(request.payload) as WsPayload<T>;
    payloads.push(payload);
    const entry = { socket, id: request.id };
    open.add(entry);
    const items = initial(payload);
    if (items.length > 0) socket.sendChunk(request.id, items.map(encodeSuccess));
    return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.sync(() => open.delete(entry))));
  });
  return {
    payloads,
    push: (...items) => {
      for (const { socket, id } of open) socket.sendChunk(id, items.map(encodeSuccess));
    },
  };
};

export interface HttpRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: string | null;
  readonly bytes: Uint8Array | null;
}

/** Serves `pathname` on `host` with `reply` and returns the requests it got, in order. */
export const route = (
  host: FakeHost,
  pathname: string,
  reply: (request: HttpRequest) => Effect.Effect<Response>,
): Array<HttpRequest> => {
  const received: Array<HttpRequest> = [];
  host.setHttpHandler(pathname, ({ url, method, headers, body, bytes }) => {
    const request = { method, url, headers, body, bytes };
    received.push(request);
    return reply(request);
  });
  return received;
};
