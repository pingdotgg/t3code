import { WsRpcGroup } from "@t3tools/contracts/rpc";
import type { FakeHost, FakeWebSocket } from "./FakeHost.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Deferred from "effect/Deferred";

type WsRpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;
export type WsTag = WsRpcs["_tag"];
type RpcOf<T extends WsTag> = Rpc.ExtractTag<WsRpcs, T>;
export type WsPayload<T extends WsTag> = Rpc.Payload<RpcOf<T>>;
export type WsSuccess<T extends WsTag> = Rpc.Success<RpcOf<T>>;
export type WsChunk<T extends WsTag> = Rpc.SuccessChunk<RpcOf<T>>;
export type WsError<T extends WsTag> = Rpc.Error<RpcOf<T>>;
/** What ends a call: its error, or for a stream also the stream's own failures. */
export type WsFailure<T extends WsTag> = Rpc.ErrorExit<RpcOf<T>>;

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
  const stream = RpcSchema.isStreamSchema(rpc.successSchema) ? rpc.successSchema : undefined;
  const success: Schema.Top = stream?.success ?? rpc.successSchema;
  // A stream declares its failures with its items; the RPC's own error schema stays never.
  const error: Schema.Top =
    stream === undefined ? rpc.errorSchema : Schema.Union([rpc.errorSchema, stream.error]);
  const json = (schema: Schema.Top) =>
    Schema.toCodecJson(schema) as unknown as Schema.Codec<unknown, unknown>;
  const encode = (schema: Schema.Top) => {
    const run = Schema.encodeUnknownSync(json(schema));
    return (value: unknown) => run(value);
  };
  return {
    decodePayload: Schema.decodeUnknownSync(json(rpc.payloadSchema)),
    encodeSuccess: encode(success),
    encodeError: encode(error),
  };
};

/** A defect a reply dies with to answer as a server whose handler crashed with `message`. */
export class WsDefect extends Schema.TaggedError<WsDefect>()("WsDefect", {
  message: Schema.String,
}) {}
const isWsDefect = Schema.is(WsDefect);

/**
 * Answers a unary RPC on `host` and returns the payloads it was sent, in order. A reply that
 * fails answers with that error, as the server's declared failure; one that dies with a
 * `WsDefect` answers with that defect.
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
      Effect.catchDefect((defect) =>
        isWsDefect(defect)
          ? Effect.sync(() => socket.sendExitDie(request.id, defect.message))
          : Effect.die(defect),
      ),
    );
  });
  return received;
};

export interface WsSubscription<T extends WsTag> {
  readonly payloads: ReadonlyArray<WsPayload<T>>;
  /**
   * Sends `items` to the open subscriptions whose opening payload `to` accepts, as a server sends
   * a thread's events only to that thread's subscribers; to every one when `to` is omitted.
   */
  readonly push: (
    items: ReadonlyArray<WsChunk<T>>,
    to?: (payload: WsPayload<T>) => boolean,
  ) => void;
}

/**
 * Holds a streaming RPC's subscriptions open, sending `initial` to each as it opens. One that
 * `fails` answers ends with that error instead, as the server's declared failure.
 */
export const subscription = <T extends WsTag>(
  host: FakeHost,
  tag: T,
  initial: (payload: WsPayload<T>) => ReadonlyArray<WsChunk<T>> = () => [],
  fails: (payload: WsPayload<T>) => WsFailure<T> | undefined = () => undefined,
): WsSubscription<T> => {
  const { decodePayload, encodeSuccess, encodeError } = codecs(tag);
  const payloads: Array<WsPayload<T>> = [];
  const open = new Set<{
    readonly socket: FakeWebSocket;
    readonly id: string | number;
    readonly payload: WsPayload<T>;
  }>();
  host.setRpcHandler(tag, ({ socket, request, interrupted }) => {
    const payload = decodePayload(request.payload) as WsPayload<T>;
    payloads.push(payload);
    const failure = fails(payload);
    if (failure !== undefined) {
      return Effect.sync(() => socket.sendExitFail(request.id, encodeError(failure)));
    }
    const entry = { socket, id: request.id, payload };
    open.add(entry);
    const items = initial(payload);
    if (items.length > 0) socket.sendChunk(request.id, items.map(encodeSuccess));
    return Deferred.await(interrupted).pipe(Effect.ensuring(Effect.sync(() => open.delete(entry))));
  });
  return {
    payloads,
    push: (items, to) => {
      for (const { socket, id, payload } of open) {
        if (to === undefined || to(payload)) socket.sendChunk(id, items.map(encodeSuccess));
      }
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
