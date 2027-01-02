import type * as AcpCompat from "./compat.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Stdio from "effect/Stdio";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import * as AcpSchema from "./schema.ts";
import * as AcpSchemaV1 from "./_generated/schema-v1.gen.ts";
import { CLIENT_METHODS } from "./_generated/meta.gen.ts";
import * as AcpError from "./errors.ts";
import { groupV2SessionUpdateVariants, isolateNotificationHandler } from "./_internal/shared.ts";
const isAcpError = Schema.is(AcpError.AcpError);

export interface AcpProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export interface AcpRequestContext {
  readonly requestId: string;
  readonly method: string;
}

export function acpRequestIdentity(requestId: AcpError.AcpRequestId): string {
  const prefix = "$t3:jsonrpc:";
  if (typeof requestId === "number") return `${prefix}number:${requestId}`;
  return requestId.startsWith(prefix) ? `${prefix}string:${requestId}` : requestId;
}

export type AcpRequestHandler<Request, Response> = (
  request: Request,
  context: AcpRequestContext,
) => Effect.Effect<Response, AcpError.AcpError>;

export type AcpIncomingNotification =
  | {
      readonly _tag: "SessionUpdate";
      readonly method: typeof CLIENT_METHODS.session_update;
      readonly params:
        | AcpSchema.UpdateSessionNotification
        | AcpSchemaV1.SessionNotification
        | AcpCompat.SessionNotification;
    }
  | {
      readonly _tag: "ElicitationComplete";
      readonly method: typeof CLIENT_METHODS.elicitation_complete | "session/elicitation/complete";
      readonly params: AcpSchema.CompleteElicitationNotification;
    }
  | {
      readonly _tag: "ExtNotification";
      readonly method: string;
      readonly params: unknown;
    };

export interface AcpStdio extends Omit<Stdio.Stdio, "stdin"> {
  readonly stdin: Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpError.AcpError>;
}

export interface AcpPatchedProtocolOptions {
  readonly stdio: AcpStdio;
  readonly rawNotifications?: boolean;
  readonly terminationError?: Effect.Effect<AcpError.AcpError>;
  readonly serverRequestMethods: ReadonlySet<string>;
  /** Interrupts the handler of a request the agent withdraws with `$/cancel_request`. */
  readonly interruptCancelledRequests?: boolean;
  /** On disconnect, leave this request unanswered instead of turning interruption into an error. */
  readonly withholdInterruptedReply?: (requestId: string) => boolean;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (event: AcpProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onIncomingRequest?: (
    requestId: string,
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, never>;

  readonly transformSessionUpdate?: (
    notification:
      | AcpSchema.UpdateSessionNotification
      | AcpSchemaV1.SessionNotification
      | AcpCompat.SessionNotification,
  ) =>
    | AcpSchema.UpdateSessionNotification
    | AcpSchemaV1.SessionNotification
    | AcpCompat.SessionNotification;
  readonly onNotification?: (
    notification: AcpIncomingNotification,
  ) => Effect.Effect<void, AcpError.AcpError, never>;
  /**
   * Runs with the payload, as received, of a notification that failed to decode and is dropped.
   * It finishes before the next message is read; a failure in it does not stop the reader.
   */
  readonly onUndecodableNotification?: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, AcpError.AcpError, never>;
  readonly onExtRequest?: (
    method: string,
    params: unknown,
    context: AcpRequestContext,
  ) => Effect.Effect<unknown, AcpError.AcpError, never>;
  readonly onTermination?: (error: AcpError.AcpError) => Effect.Effect<void, never, never>;
  readonly onOutgoingResponseFailure?: (
    requestId: string,
    error: AcpError.AcpError,
  ) => Effect.Effect<void, never>;
  readonly onOutgoingResponse?: (requestId: string) => Effect.Effect<void, never>;
  readonly testHooks?: {
    readonly onOutgoingWriteAdmitted?: () => Effect.Effect<void>;
    readonly onOutgoingWriterExit?: (input: {
      readonly intentionalEnd: boolean;
    }) => Effect.Effect<void>;
  };
}

/**
 * Provided to a request call, settles once that request is queued for writing. Messages queued
 * later are written after it; the call itself returns only with the reply.
 */
export const AcpOutgoingQueued = Context.Reference<Deferred.Deferred<void> | undefined>(
  "effect-acp/protocol/AcpOutgoingQueued",
  { defaultValue: () => undefined },
);

export interface AcpPatchedProtocol {
  readonly clientProtocol: RpcClient.Protocol["Service"];
  readonly serverProtocol: RpcServer.Protocol["Service"];
  readonly incoming: Stream.Stream<AcpIncomingNotification>;
  readonly request: (method: string, payload: unknown) => Effect.Effect<unknown, AcpError.AcpError>;
  readonly notify: (method: string, payload: unknown) => Effect.Effect<void, AcpError.AcpError>;
}

interface AcpPendingRequest {
  readonly deferred: Deferred.Deferred<unknown, AcpError.AcpError>;
  readonly method: string;
}

/** A decoded wire message and the length of the JSON line it arrived on. */
interface AcpDecodedWireMessage {
  readonly message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded;
  readonly lineLength: number;
}

interface AcpBufferedRawNotification {
  readonly notification: AcpIncomingNotification;
  readonly lineLength: number;
}

interface AcpOutgoingWrite {
  readonly acknowledgement?: Deferred.Deferred<void, AcpError.AcpError>;
  readonly payload: string | Uint8Array;
}

interface AcpOutgoingWriterState {
  readonly outstandingAcknowledgements: ReadonlySet<Deferred.Deferred<void, AcpError.AcpError>>;
  readonly intentionalEnd: boolean;
  readonly terminalError?: AcpError.AcpError;
}

// ACP v2 lists work that outlives foreground work on every state update; alpha.3 omits that
// field. Items stay loose so one the client cannot read does not drop the state update.
const backgroundSnapshot = Schema.optionalKey(
  Schema.NullOr(
    Schema.Array(
      Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [
        Schema.Record(Schema.String, Schema.Json),
      ]),
    ),
  ),
);
// Agent-specific shapes the generated schemas reject, tried before them for these update kinds.
const sessionUpdateExtensions = [
  {
    // Claude ACP v2 reports prompt failures on idle; alpha.3 omits that field.
    kinds: ["state_update"],
    schema: Schema.Struct({
      ...AcpSchema.UpdateSessionNotification.fields,
      update: Schema.Struct({
        sessionUpdate: Schema.Literal("state_update"),
        state: Schema.Literal("idle"),
        stopReason: Schema.optionalKey(Schema.NullOr(AcpSchema.StopReason)),
        usage: Schema.optionalKey(Schema.NullOr(AcpSchema.Usage)),
        error: Schema.optionalKey(Schema.NullOr(AcpSchema.Error)),
        background: backgroundSnapshot,
        _meta: AcpSchema.UpdateSessionNotification.fields._meta,
      }),
    }),
  },
  {
    kinds: ["state_update"],
    schema: Schema.Struct({
      ...AcpSchema.UpdateSessionNotification.fields,
      update: Schema.Struct({
        sessionUpdate: Schema.Literal("state_update"),
        state: Schema.Literals(["running", "requires_action"]),
        background: backgroundSnapshot,
        _meta: AcpSchema.UpdateSessionNotification.fields._meta,
      }),
    }),
  },
  {
    // fx reports command cancellation outside ACP's standard tool fields.
    kinds: ["tool_call", "tool_call_update"],
    schema: Schema.Struct({
      ...AcpSchemaV1.SessionNotification.fields,
      update: Schema.Struct({
        ...AcpSchemaV1.ToolCallUpdate.fields,
        sessionUpdate: Schema.Literals(["tool_call", "tool_call_update"]),
        command_result: Schema.Json,
      }),
    }),
  },
];
const sessionUpdateUnion = Schema.Union([
  ...sessionUpdateExtensions.map((extension) => extension.schema),
  AcpSchema.UpdateSessionNotification,
  AcpSchemaV1.SessionNotification,
]);
type DecodeSessionUpdate = (
  payload: unknown,
) => Effect.Effect<typeof sessionUpdateUnion.Type, Schema.SchemaError>;
const decodeSessionUpdateFully: DecodeSessionUpdate =
  Schema.decodeUnknownEffect(sessionUpdateUnion);

// Effect's union narrows only on top-level literals, so every streamed chunk used to fail each
// member before it. Each kind gets the union of only the members that can accept it, in the same
// order. A v2 variant accepts only its own literal and the generated catch-all rejects every known one.
const v2SessionUpdateVariants = groupV2SessionUpdateVariants();
const makeSessionUpdateKindDecoder = (kind: string | undefined): DecodeSessionUpdate => {
  const v2Variants =
    (kind === undefined ? undefined : v2SessionUpdateVariants.byKind.get(kind)) ??
    v2SessionUpdateVariants.catchAll;
  const decode = Schema.decodeUnknownExit(
    Schema.Union([
      ...sessionUpdateExtensions
        .filter((extension) => kind !== undefined && extension.kinds.includes(kind))
        .map((extension) => extension.schema),
      Schema.Struct({
        ...AcpSchema.UpdateSessionNotification.fields,
        update: Schema.Union(
          v2Variants.map((variant) => Schema.make<Schema.Codec<unknown>>(variant)),
        ),
      }),
      AcpSchemaV1.SessionNotification,
    ]),
  ) as (payload: unknown) => Exit.Exit<typeof sessionUpdateUnion.Type, Schema.SchemaError>;
  // A narrowed union reports fewer alternatives; failures keep the full union's error.
  return (payload) => {
    const decoded = decode(payload);
    return Exit.isSuccess(decoded) ? decoded : decodeSessionUpdateFully(payload);
  };
};
const sessionUpdateKindDecoders = new Map(
  [
    ...v2SessionUpdateVariants.byKind.keys(),
    ...sessionUpdateExtensions.flatMap((extension) => extension.kinds),
  ].map((kind) => [kind, makeSessionUpdateKindDecoder(kind)]),
);
const decodeCustomSessionUpdate = makeSessionUpdateKindDecoder(undefined);
const decodeSessionUpdate: DecodeSessionUpdate = (payload) => {
  const update =
    typeof payload === "object" && payload !== null && "update" in payload
      ? payload.update
      : undefined;
  const kind =
    typeof update === "object" && update !== null && "sessionUpdate" in update
      ? update.sessionUpdate
      : undefined;
  if (typeof kind !== "string") return decodeSessionUpdateFully(payload);
  return (sessionUpdateKindDecoders.get(kind) ?? decodeCustomSessionUpdate)(payload);
};
const decodeElicitationComplete = Schema.decodeUnknownEffect(
  AcpSchema.CompleteElicitationNotification,
);
const CANCEL_REQUEST_METHOD = "$/cancel_request";
const decodeCancelRequest = Schema.decodeUnknownEffect(AcpSchema.CancelRequestNotification);
const parserFactory = RpcSerialization.ndJsonRpc();
const decodeReplyBatch = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: AcpError.AcpRequestId })),
);
// ndJsonRpc skips lines that are not JSON. A malformed agent line has to end the
// session, so frames are split here and each nonblank one goes through the strict codec.
const makeStrictNdJsonRpcParser = (options: AcpPatchedProtocolOptions) => {
  const codec = RpcSerialization.jsonRpc().makeUnsafe();
  const decoder = new TextDecoder();
  let buffer = "";
  // The codec sends one frame for a whole batch. Its request ids are kept from the way in, so an
  // ordinary reply needs no parsing.
  const batches = new Map<AcpError.AcpRequestId, ReadonlyArray<AcpError.AcpRequestId>>();
  const decodeLine = (line: string): ReadonlyArray<AcpDecodedWireMessage> => {
    const messages = codec.decode(line);
    let ids: Array<AcpError.AcpRequestId> | undefined;
    return messages.map((decoded) => {
      const message = normalizeAcpJsonRpcError(
        decoded as RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
      );
      if (messages.length > 1 && message._tag === "Request" && message.id !== "") {
        (ids ??= []).push(message.id);
        batches.set(message.id, ids);
      }
      return { message, lineLength: line.length };
    });
  };
  return {
    // Every message in a batch line is charged the whole line.
    decode: (bytes: Uint8Array | string): ReadonlyArray<AcpDecodedWireMessage> => {
      const chunk = typeof bytes === "string" ? bytes : decoder.decode(bytes, { stream: true });
      const lastNewline = chunk.lastIndexOf("\n");
      // Splitting the whole buffer per chunk is quadratic for multi-megabyte lines.
      if (lastNewline === -1) {
        buffer += chunk;
        return [];
      }
      const lines = (buffer + chunk.slice(0, lastNewline)).split("\n");
      buffer = chunk.slice(lastNewline + 1);
      return lines.flatMap((line) => (line.trim() === "" ? [] : decodeLine(line)));
    },
    // A truncated final line is left to the exit status, which explains a crash better.
    end: (): ReadonlyArray<AcpDecodedWireMessage> => {
      const line = buffer + decoder.decode();
      buffer = "";
      try {
        return line.trim() === "" ? [] : decodeLine(line);
      } catch {
        return [];
      }
    },
    encode: (response: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded) => {
      const encoded = codec.encode(response);
      if (encoded === undefined) return undefined;
      const json = typeof encoded === "string" ? encoded : new TextDecoder().decode(encoded);
      const batch = response._tag === "Exit" ? batches.get(response.requestId) : undefined;
      for (const id of batch ?? []) batches.delete(id);
      if (!json.includes('"_tag":"Cause"')) {
        return batch === undefined
          ? `${json}\n`
          : { payload: `${json}\n`, ids: batch.map(acpRequestIdentity) };
      }
      const frame = normalizeOutgoingFrame(JSON.parse(json), options);
      if (frame === undefined) return undefined;
      const payload = `${JSON.stringify(frame)}\n`;
      // The exit completing a batch may itself have been withheld.
      return Array.isArray(frame)
        ? { payload, ids: decodeReplyBatch(frame).map(({ id }) => acpRequestIdentity(id)) }
        : payload;
    },
  };
};
const isCauseResponse = Schema.is(
  Schema.Struct({
    id: Schema.optional(Schema.NullOr(AcpError.AcpRequestId)),
    error: Schema.TaggedStruct("Cause", { data: Schema.Array(Schema.Unknown) }),
  }),
);
const isProtocolFailure = Schema.is(Schema.TaggedStruct("Fail", { error: AcpSchema.Error }));
const isInterruptReason = Schema.is(Schema.TaggedStruct("Interrupt", {}));

// Normalize only Effect's error envelope after the codec has completed batch tracking.
function normalizeOutgoingFrame(frame: unknown, options: AcpPatchedProtocolOptions): unknown {
  if (Array.isArray(frame)) {
    const replies = frame
      .map((entry) => normalizeOutgoingFrame(entry, options))
      .filter((entry) => entry !== undefined);
    return replies.length === 0 ? undefined : replies;
  }
  if (!isCauseResponse(frame)) return frame;
  const reasons = frame.error.data.filter((reason) => !isInterruptReason(reason));
  const interrupted = reasons.length === 0 && frame.error.data.length > 0;
  if (
    interrupted &&
    frame.id != null &&
    options.withholdInterruptedReply?.(acpRequestIdentity(frame.id))
  ) {
    return undefined;
  }
  const [failure] = reasons;
  const error =
    reasons.length === 1 && isProtocolFailure(failure)
      ? failure.error
      : (options.interruptCancelledRequests && interrupted
          ? AcpError.AcpRequestError.requestCancelled()
          : AcpError.AcpRequestError.internalError()
        ).toProtocolError();
  return {
    ...frame,
    error: {
      code: error.code,
      message: error.message,
      ...(error.data === undefined ? {} : { data: error.data }),
    },
  };
}

// Unread raw notifications are best-effort. The newest is always kept; older
// ones are dropped once the backlog passes either limit. The length limit counts
// JSON line characters (UTF-16 code units), not bytes or heap size.
const MAX_BUFFERED_RAW_NOTIFICATIONS = 32;
const MAX_BUFFERED_RAW_NOTIFICATION_JSON_LENGTH = 16 * 1024 * 1024;

const decodeFailureDiagnostics = (error: AcpError.AcpProtocolParseError) => ({
  operation: error.operation,
  ...(error.method === undefined ? {} : { method: error.method }),
  ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
  ...(error.issueCount === undefined ? {} : { issueCount: error.issueCount }),
  ...(error.issueKinds === undefined ? {} : { issueKinds: error.issueKinds }),
  ...(error.maximumPathDepth === undefined ? {} : { maximumPathDepth: error.maximumPathDepth }),
  ...(error.issueSummary === undefined ? {} : { issueSummary: error.issueSummary }),
});
const encodeJsonRpcNotification = Schema.encodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      method: Schema.String,
      params: Schema.Unknown,
    }),
  ),
);

/**
 * First id for typed Effect RPC requests. Starts within signed int32 for SDKs that reject
 * larger numeric ids (e.g. the Kotlin ACP SDK decodes ids as `Int`), while staying far
 * above extension ids, which count up from 1.
 */
export const RPC_REQUEST_ID_START = 2 ** 30;

const isEffectRpcRequestId = (requestId: AcpError.AcpRequestId): boolean =>
  typeof requestId === "number" && Number.isSafeInteger(requestId);

/**
 * Effect RPC's JSON-RPC codec treats a standard JSON-RPC error object as a
 * defect unless it carries Effect's private `_tag: "Cause"` envelope.
 */
function normalizeAcpJsonRpcError(
  message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
): RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded {
  if (message._tag !== "Exit" || message.exit._tag !== "Failure") return message;
  const [failure] = message.exit.cause;
  if (
    message.exit.cause.length !== 1 ||
    failure?._tag !== "Die" ||
    !isProtocolError(failure.defect)
  ) {
    return message;
  }
  return {
    ...message,
    exit: {
      _tag: "Failure",
      cause: [{ _tag: "Fail", error: failure.defect }],
    },
  };
}

export const makeAcpPatchedProtocol = Effect.fn("makeAcpPatchedProtocol")(function* (
  options: AcpPatchedProtocolOptions,
): Effect.fn.Return<AcpPatchedProtocol, never, Scope.Scope> {
  const parser = makeStrictNdJsonRpcParser(options);
  const serverQueue = yield* Queue.unbounded<RpcMessage.FromClientEncoded>();
  const clientQueue = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const rawNotifications =
    options.rawNotifications === false
      ? undefined
      : yield* Queue.unbounded<AcpBufferedRawNotification, Cause.Done<void>>();
  // JSON length of the notifications still in the queue. `incoming` takes one
  // at a time, so a slow reader holds at most one outside this budget.
  let rawNotificationsJsonLength = 0;
  // Raw readers finish with the connection: termination ends the queue, and so
  // does closing the scope, which interrupts the reader before it terminates.
  if (rawNotifications) yield* Effect.addFinalizer(() => Queue.end(rawNotifications));
  const disconnects = yield* Queue.unbounded<number>();
  const outgoing = yield* Queue.unbounded<AcpOutgoingWrite, AcpError.AcpError | Cause.Done<void>>();
  const outgoingWriterState = yield* Ref.make<AcpOutgoingWriterState>({
    intentionalEnd: false,
    outstandingAcknowledgements: new Set(),
  });
  const nextRequestId = yield* Ref.make(1);
  const warnedDecodeFailures = new Set<string>();
  const terminationHandled = yield* Ref.make(false);
  const terminationFailure = yield* Deferred.make<never, AcpError.AcpError>();
  const extPending = yield* Ref.make(new Map<string, AcpPendingRequest>());

  const ensureActive = Ref.get(terminationHandled).pipe(
    Effect.flatMap((terminated) => (terminated ? Deferred.await(terminationFailure) : Effect.void)),
  );

  const logProtocol = (event: AcpProtocolLogEvent) => {
    if (event.direction === "incoming" && !options.logIncoming) {
      return Effect.void;
    }
    if (event.direction === "outgoing" && !options.logOutgoing) {
      return Effect.void;
    }
    return (
      options.logger?.(event) ??
      Effect.logDebug("ACP protocol event").pipe(Effect.annotateLogs({ event }))
    );
  };

  const offerOutgoing = Effect.fn("offerOutgoing")(function* (
    message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
    onBatch?: (ids: ReadonlyArray<string>) => void,
  ) {
    // RpcClient emits `@effect/rpc/Interrupt` when a pending request's fiber is interrupted.
    // ACP has no such method; agents log it as an error and cannot act on it, so drop it.
    if (message._tag === "Interrupt") {
      return;
    }
    yield* ensureActive;
    yield* logProtocol({
      direction: "outgoing",
      stage: "decoded",
      payload: message,
    });

    const method = message._tag === "Request" ? message.tag : undefined;
    const encodedRequestId =
      message._tag === "Request"
        ? message.id
        : "requestId" in message
          ? message.requestId
          : undefined;
    const requestId = encodedRequestId === "" ? undefined : encodedRequestId;
    const frame = yield* Effect.try({
      try: () => parser.encode(message),
      catch: (cause) => AcpError.AcpProtocolParseError.fromEncodingError(method, requestId, cause),
    });

    if (frame !== undefined) {
      const encoded = typeof frame === "string" ? frame : frame.payload;
      if (typeof frame !== "string") onBatch?.(frame.ids);
      yield* logProtocol({
        direction: "outgoing",
        stage: "raw",
        payload: encoded,
      });

      yield* ensureActive;
      const acknowledgement =
        message._tag === "Exit" ? yield* Deferred.make<void, AcpError.AcpError>() : undefined;
      const admissionError = yield* Ref.modify(outgoingWriterState, (state) => {
        if (state.terminalError !== undefined) {
          return [state.terminalError, state] as const;
        }
        if (acknowledgement === undefined) {
          return [undefined, state] as const;
        }
        return [
          undefined,
          {
            ...state,
            outstandingAcknowledgements: new Set(state.outstandingAcknowledgements).add(
              acknowledgement,
            ),
          },
        ] as const;
      });
      if (admissionError !== undefined) {
        return yield* admissionError;
      }
      if (options.testHooks?.onOutgoingWriteAdmitted !== undefined) {
        yield* options.testHooks.onOutgoingWriteAdmitted();
      }
      yield* Queue.offer(outgoing, {
        payload: encoded,
        ...(acknowledgement === undefined ? {} : { acknowledgement }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new AcpError.AcpTransportError({
              detail: "Failed to queue an outgoing ACP message",
              cause,
            }),
        ),
        Effect.filterOrFail(
          (accepted) => accepted,
          () =>
            new AcpError.AcpTransportError({
              detail: "The ACP output queue was closed before accepting a message",
              cause: "Output queue closed",
            }),
        ),
        Effect.tapError((error) =>
          acknowledgement === undefined
            ? Effect.void
            : Ref.update(outgoingWriterState, (state) => {
                const updated = new Set(state.outstandingAcknowledgements);
                updated.delete(acknowledgement);
                return { ...state, outstandingAcknowledgements: updated };
              }).pipe(Effect.andThen(Deferred.fail(acknowledgement, error)), Effect.asVoid),
        ),
      );
      const queued = yield* AcpOutgoingQueued;
      if (queued !== undefined) {
        yield* Deferred.succeed(queued, undefined);
      }
      if (acknowledgement !== undefined) {
        yield* Deferred.await(acknowledgement);
      }
      if (message._tag === "Exit" && options.onOutgoingResponse !== undefined) {
        if (typeof frame === "string")
          yield* options.onOutgoingResponse(acpRequestIdentity(message.requestId));
        else yield* Effect.forEach(frame.ids, options.onOutgoingResponse, { discard: true });
      }
    }
  });

  const resolveExtPending = (
    requestId: AcpError.AcpRequestId,
    onFound: (pendingRequest: AcpPendingRequest) => Effect.Effect<void>,
  ) =>
    Ref.modify(extPending, (pending) => {
      const pendingKey = acpRequestIdentity(requestId);
      const pendingRequest = pending.get(pendingKey);
      if (!pendingRequest) {
        return [Effect.void, pending] as const;
      }
      const next = new Map(pending);
      next.delete(pendingKey);
      return [onFound(pendingRequest), next] as const;
    }).pipe(Effect.flatten);

  const removeExtPending = (requestId: AcpError.AcpRequestId) =>
    Ref.update(extPending, (pending) => {
      const pendingKey = acpRequestIdentity(requestId);
      if (!pending.has(pendingKey)) {
        return pending;
      }
      const next = new Map(pending);
      next.delete(pendingKey);
      return next;
    });

  const completeExtPendingFailure = (requestId: AcpError.AcpRequestId, error: AcpError.AcpError) =>
    resolveExtPending(requestId, ({ deferred }) => Deferred.fail(deferred, error));

  const completeExtPendingSuccess = (requestId: AcpError.AcpRequestId, value: unknown) =>
    resolveExtPending(requestId, ({ deferred }) => Deferred.succeed(deferred, value));

  const failAllExtPending = (error: AcpError.AcpError) =>
    Ref.getAndSet(extPending, new Map()).pipe(
      Effect.flatMap((pending) =>
        Effect.forEach([...pending.values()], ({ deferred }) => Deferred.fail(deferred, error), {
          discard: true,
        }),
      ),
    );

  const dispatchNotification = (notification: AcpIncomingNotification, lineLength: number) => {
    // A failing or dying handler must not stop the reader, or every later
    // message on the connection goes unanswered.
    const handle = options.onNotification
      ? isolateNotificationHandler(options.onNotification(notification))
      : Effect.void;
    if (!rawNotifications) return handle;

    // Offer first so an ended queue rejects the notification without evicting the
    // backlog readers are still draining. Offer and eviction share one sync block,
    // so readers never see more than the limits allow.
    return Effect.sync(() => {
      if (!Queue.offerUnsafe(rawNotifications, { notification, lineLength })) return;
      rawNotificationsJsonLength += lineLength;
      while (
        Queue.sizeUnsafe(rawNotifications) > MAX_BUFFERED_RAW_NOTIFICATIONS ||
        (Queue.sizeUnsafe(rawNotifications) > 1 &&
          rawNotificationsJsonLength > MAX_BUFFERED_RAW_NOTIFICATION_JSON_LENGTH)
      ) {
        const dropped = Queue.takeUnsafe(rawNotifications);
        if (dropped === undefined || Exit.isFailure(dropped)) break;
        rawNotificationsJsonLength -= dropped.value.lineLength;
      }
    }).pipe(Effect.andThen(handle));
  };

  const emitClientProtocolError = (error: AcpError.AcpError) =>
    Queue.offer(clientQueue, {
      _tag: "ClientProtocolError",
      error: new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "ACP protocol terminated.",
          cause: error,
        }),
      }),
    }).pipe(Effect.asVoid);

  // A broken pipe can win the race against the exit that explains it; wait briefly on the live clock.
  const preferProcessExit = Effect.fn("preferProcessExit")(function* (error: AcpError.AcpError) {
    if (!options.terminationError) return error;
    return yield* options.terminationError.pipe(
      Effect.timeoutOption("250 millis"),
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
      Effect.map(Option.getOrElse(() => error)),
      Effect.catchDefect(() => Effect.succeed(error)),
    );
  });

  const handleTermination = (
    fallback: AcpError.AcpError,
    classify: Effect.Effect<AcpError.AcpError> = preferProcessExit(fallback),
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Ref.modify(terminationHandled, (handled) => {
        if (handled) {
          return [Effect.void, true] as const;
        }
        return [
          Effect.gen(function* () {
            yield* Queue.offer(disconnects, 0);
            if (rawNotifications) yield* Queue.end(rawNotifications);
            const classified = yield* Effect.exit(restore(classify));
            const error = Exit.isSuccess(classified) ? classified.value : fallback;
            yield* Deferred.fail(terminationFailure, error);
            yield* failAllExtPending(error);
            yield* emitClientProtocolError(error);
            const interrupted =
              Exit.isFailure(classified) && Cause.hasInterruptsOnly(classified.cause);
            if (options.onTermination) {
              if (interrupted) {
                yield* Effect.forkDetach(options.onTermination(error));
              } else {
                yield* restore(options.onTermination(error));
              }
            }
            if (interrupted) {
              return yield* Effect.failCause(classified.cause);
            }
          }),
          true,
        ] as const;
      }).pipe(Effect.flatten),
    );

  const respondWithSuccess = (requestId: AcpError.AcpRequestId, value: unknown) =>
    offerOutgoing({
      _tag: "Exit",
      requestId,
      exit: {
        _tag: "Success",
        value,
      },
    });

  const respondWithError = (requestId: AcpError.AcpRequestId, error: AcpError.AcpRequestError) =>
    offerOutgoing({
      _tag: "Exit",
      requestId,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: error.toProtocolError(),
          },
        ],
      },
    });

  const handleExtRequest = (message: RpcMessage.RequestEncoded) => {
    if (!options.onExtRequest) {
      return respondWithError(message.id, AcpError.AcpRequestError.methodNotFound(message.tag));
    }
    return options
      .onExtRequest(message.tag, message.payload, {
        requestId: acpRequestIdentity(message.id),
        method: message.tag,
      })
      .pipe(
        Effect.matchCauseEffect({
          onFailure: (cause) => {
            const failure = Cause.hasDies(cause) ? Option.none() : Cause.findErrorOption(cause);
            if (Option.isSome(failure)) {
              return respondWithError(
                message.id,
                AcpError.AcpRequestError.fromExtensionHandlerError(failure.value, message.tag),
              );
            }
            return Effect.logError(
              `ACP extension request handler failed for '${message.tag}'`,
              cause,
            ).pipe(
              Effect.andThen(
                respondWithError(
                  message.id,
                  AcpError.AcpRequestError.internalError(
                    `ACP extension request handler failed for method '${message.tag}'`,
                    undefined,
                    {
                      method: message.tag,
                      operation: "handle-extension-request",
                      cause: Cause.squash(cause),
                    },
                  ),
                ),
              ),
            );
          },
          onSuccess: (value) => respondWithSuccess(message.id, value),
        }),
      );
  };

  // Drop undecodable notifications without ending working sessions; newer specs may add unknown shapes.
  // Warn once per distinct failure per connection because agents repeat bad payloads.
  const dropUndecodableNotification =
    (method: string, payload: unknown) => (cause: Schema.SchemaError) => {
      const error = AcpError.AcpProtocolParseError.fromSchemaError(
        "decode-notification-payload",
        method,
        cause,
      );
      const diagnostics = decodeFailureDiagnostics(error);
      const key = `${method}\n${error.issueSummary}`;
      const firstOfItsKind = !warnedDecodeFailures.has(key);
      warnedDecodeFailures.add(key);
      return logProtocol({
        direction: "incoming",
        stage: "decode_failed",
        payload: diagnostics,
      }).pipe(
        Effect.andThen(
          firstOfItsKind
            ? Effect.logWarning("Dropped an ACP notification that failed to decode").pipe(
                Effect.annotateLogs(diagnostics),
              )
            : Effect.void,
        ),
        Effect.andThen(
          options.onUndecodableNotification
            ? isolateNotificationHandler(options.onUndecodableNotification(method, payload))
            : Effect.void,
        ),
      );
    };

  const handleRequestEncoded = (message: RpcMessage.RequestEncoded, lineLength: number) => {
    if (message.id === "") {
      if (message.tag === CLIENT_METHODS.session_update) {
        return decodeSessionUpdate(message.payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(CLIENT_METHODS.session_update, message.payload),
            onSuccess: (params) =>
              dispatchNotification(
                {
                  _tag: "SessionUpdate",
                  method: CLIENT_METHODS.session_update,
                  params: options.transformSessionUpdate?.(params) ?? params,
                },
                lineLength,
              ),
          }),
        );
      }
      if (
        message.tag === CLIENT_METHODS.elicitation_complete ||
        message.tag === "session/elicitation/complete"
      ) {
        const method = message.tag;
        return decodeElicitationComplete(message.payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(method, message.payload),
            onSuccess: (params) =>
              dispatchNotification({ _tag: "ElicitationComplete", method, params }, lineLength),
          }),
        );
      }
      if (options.interruptCancelledRequests && message.tag === CANCEL_REQUEST_METHOD) {
        return decodeCancelRequest(message.payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(CANCEL_REQUEST_METHOD, message.payload),
            // Queued behind its request, so a cancel sent right after it still finds the handler.
            onSuccess: ({ requestId }) =>
              requestId === null
                ? Effect.void
                : Queue.offer(serverQueue, { _tag: "Interrupt", requestId }).pipe(Effect.asVoid),
          }),
        );
      }
      return dispatchNotification(
        { _tag: "ExtNotification", method: message.tag, params: message.payload },
        lineLength,
      );
    }

    const observeIncoming =
      options.onIncomingRequest?.(acpRequestIdentity(message.id), message.tag, message.payload) ??
      Effect.void;

    if (!options.serverRequestMethods.has(message.tag)) {
      return observeIncoming.pipe(
        Effect.andThen(handleExtRequest(message)),
        Effect.catchTags({
          AcpProtocolParseError: (error) =>
            Effect.logWarning(error).pipe(
              Effect.annotateLogs({
                method: message.tag,
                requestId: message.id,
                operation: error.operation,
              }),
              Effect.andThen(
                respondWithError(
                  message.id,
                  AcpError.AcpRequestError.fromExtensionResponseEncodingError(
                    message.tag,
                    message.id,
                    error,
                  ),
                ),
              ),
            ),
        }),
        Effect.asVoid,
      );
    }

    return observeIncoming.pipe(Effect.andThen(Queue.offer(serverQueue, message)), Effect.asVoid);
  };

  const forwardToRpcClient = (
    message: RpcMessage.ResponseChunkEncoded | RpcMessage.ResponseExitEncoded,
  ) =>
    isEffectRpcRequestId(message.requestId)
      ? Queue.offer(clientQueue, message).pipe(Effect.asVoid)
      : Effect.void;

  const handleExitEncoded = (message: RpcMessage.ResponseExitEncoded) =>
    Ref.get(extPending).pipe(
      Effect.flatMap((pending) => {
        const pendingRequest = pending.get(acpRequestIdentity(message.requestId));
        if (!pendingRequest) {
          return forwardToRpcClient(message);
        }
        if (message.exit._tag === "Success") {
          return completeExtPendingSuccess(message.requestId, message.exit.value);
        }
        const failure = message.exit.cause.find((entry) => entry._tag === "Fail");
        if (failure && isProtocolError(failure.error)) {
          return completeExtPendingFailure(
            message.requestId,
            AcpError.AcpRequestError.fromProtocolError(failure.error, {
              method: pendingRequest.method,
              requestId: message.requestId,
              cause: message.exit.cause,
            }),
          );
        }
        return completeExtPendingFailure(
          message.requestId,
          AcpError.AcpRequestError.fromExtensionResponseFailure(
            pendingRequest.method,
            message.requestId,
            message.exit.cause,
          ),
        );
      }),
    );

  const routeDecodedMessage = ({
    message,
    lineLength,
  }: AcpDecodedWireMessage): Effect.Effect<void, AcpError.AcpError> => {
    switch (message._tag) {
      case "Request":
        return handleRequestEncoded(message, lineLength);
      case "Exit":
        return handleExitEncoded(message);
      case "Chunk":
        return Ref.get(extPending).pipe(
          Effect.flatMap((pending) => {
            const pendingRequest = pending.get(acpRequestIdentity(message.requestId));
            return pendingRequest
              ? completeExtPendingFailure(
                  message.requestId,
                  AcpError.AcpRequestError.unsupportedStreamingResponse(
                    pendingRequest.method,
                    message.requestId,
                  ),
                )
              : forwardToRpcClient(message);
          }),
        );
      case "Defect":
      case "ClientProtocolError":
      case "Pong":
        return Queue.offer(clientQueue, message).pipe(Effect.asVoid);
      case "Ack":
      case "Interrupt":
      case "Ping":
      case "Eof":
        return Queue.offer(serverQueue, message).pipe(Effect.asVoid);
    }
  };

  yield* options.stdio.stdin.pipe(
    Stream.runForEach((data) =>
      (options.logIncoming
        ? logProtocol({
            direction: "incoming",
            stage: "raw",
            payload: typeof data === "string" ? data : new TextDecoder().decode(data),
          })
        : Effect.void
      ).pipe(
        Effect.flatMap(() =>
          Effect.try({
            try: () => parser.decode(data),
            catch: (cause) =>
              new AcpError.AcpProtocolParseError({
                operation: "decode-wire-message",
                cause,
              }),
          }),
        ),
        Effect.tap((decoded) =>
          options.logIncoming
            ? logProtocol({
                direction: "incoming",
                stage: "decoded",
                payload: decoded.map(({ message }) => message),
              })
            : Effect.void,
        ),
        Effect.tapErrorTag("AcpProtocolParseError", (error) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: decodeFailureDiagnostics(error),
          }),
        ),
        Effect.flatMap((decoded) =>
          Effect.forEach(decoded, routeDecodedMessage, {
            discard: true,
          }),
        ),
      ),
    ),
    Effect.andThen(
      Effect.suspend(() => Effect.forEach(parser.end(), routeDecodedMessage, { discard: true })),
    ),
    // Anything that ends the reader, including a defect in a callback it runs,
    // terminates the connection so pending requests fail instead of hanging.
    Effect.matchCauseEffect({
      onFailure: (cause) => {
        const failure = Cause.findErrorOption(cause);
        const error = Option.isSome(failure) ? failure.value : Cause.squash(cause);
        const normalized: AcpError.AcpError = isAcpError(error)
          ? error
          : new AcpError.AcpTransportError({
              operation: "read-input-stream",
              cause: error,
            });
        // A failed read may be the exit's echo; an ACP error or a defect is the cause itself.
        return handleTermination(
          normalized,
          Option.isSome(failure) && !isAcpError(failure.value)
            ? preferProcessExit(normalized)
            : Effect.succeed(normalized),
        );
      },
      onSuccess: () => handleTermination(new AcpError.AcpInputStreamEndedError({})),
    }),
    Effect.forkScoped,
  );

  const failOutgoingWrites = (error: AcpError.AcpError) =>
    Ref.modify(outgoingWriterState, (state) => {
      const terminalError = state.terminalError ?? error;
      return [
        [terminalError, state.outstandingAcknowledgements] as const,
        {
          ...state,
          terminalError,
          outstandingAcknowledgements: new Set<Deferred.Deferred<void, AcpError.AcpError>>(),
        },
      ] as const;
    }).pipe(
      Effect.flatMap((acknowledgements) =>
        Effect.forEach(
          acknowledgements[1],
          (acknowledgement) => Deferred.fail(acknowledgement, acknowledgements[0]),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.andThen(Queue.fail(outgoing, error)),
      Effect.asVoid,
    );
  const completeOutgoingWrites = () =>
    Ref.modify(outgoingWriterState, (state) => {
      return [
        state.outstandingAcknowledgements,
        {
          ...state,
          outstandingAcknowledgements: new Set<Deferred.Deferred<void, AcpError.AcpError>>(),
        },
      ] as const;
    }).pipe(
      Effect.flatMap((acknowledgements) =>
        Effect.forEach(
          acknowledgements,
          (acknowledgement) => Deferred.succeed(acknowledgement, undefined),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.asVoid,
    );
  const acknowledgeOutgoingWrite = (acknowledgement: Deferred.Deferred<void, AcpError.AcpError>) =>
    Ref.update(outgoingWriterState, (state) => {
      const updated = new Set(state.outstandingAcknowledgements);
      updated.delete(acknowledgement);
      return { ...state, outstandingAcknowledgements: updated };
    }).pipe(Effect.andThen(Deferred.succeed(acknowledgement, undefined)), Effect.asVoid);
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.flatMap((write) => {
      const acknowledgement = write.acknowledgement;
      const completion =
        acknowledgement === undefined
          ? Stream.empty
          : Stream.fromEffect(acknowledgeOutgoingWrite(acknowledgement)).pipe(Stream.drain);
      return Stream.make(write.payload).pipe(Stream.concat(completion));
    }),
    Stream.run(options.stdio.stdout()),
    Effect.onExit((exit) =>
      Exit.match(exit, {
        onFailure: (cause) => {
          const error = new AcpError.AcpTransportError({
            detail: Cause.hasInterruptsOnly(cause)
              ? "The ACP output writer was interrupted while closing"
              : "Failed to write an outgoing ACP message",
            cause,
          });
          return failOutgoingWrites(error).pipe(
            Effect.andThen(Cause.hasInterruptsOnly(cause) ? Effect.void : handleTermination(error)),
          );
        },
        onSuccess: () =>
          Ref.get(outgoingWriterState).pipe(
            Effect.flatMap((state) => {
              const handled = state.intentionalEnd
                ? completeOutgoingWrites()
                : (() => {
                    const error = new AcpError.AcpTransportError({
                      detail: "ACP output writer ended before the protocol closed",
                      cause: "Output writer ended",
                    });
                    return failOutgoingWrites(error).pipe(Effect.andThen(handleTermination(error)));
                  })();
              return handled.pipe(
                Effect.andThen(
                  options.testHooks?.onOutgoingWriterExit === undefined
                    ? Effect.void
                    : options.testHooks.onOutgoingWriterExit({
                        intentionalEnd: state.intentionalEnd,
                      }),
                ),
              );
            }),
          ),
      }),
    ),
    Effect.forkScoped,
  );

  // Protocol loops and per-message sends share the caller's operation span.
  const clientProtocol = RpcClient.Protocol.of({
    run: Effect.fnUntraced(function* (_clientId, f) {
      return yield* Stream.fromQueue(clientQueue).pipe(
        Stream.runForEach((message) => f(message)),
        Effect.forever,
      );
    }),
    send: Effect.fnUntraced(function* (_clientId, request) {
      return yield* offerOutgoing(request).pipe(
        Effect.mapError(
          (error) =>
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "Failed to send ACP protocol message.",
                cause: error,
              }),
            }),
        ),
      );
    }),
    supportsAck: true,
    supportsTransferables: false,
    codecFor: parserFactory.codecFor,
  });

  const serverProtocol = RpcServer.Protocol.of({
    run: Effect.fnUntraced(function* (f) {
      return yield* Stream.fromQueue(serverQueue).pipe(
        Stream.runForEach((message) => f(0, message)),
        Effect.forever,
      );
    }),
    disconnects,
    send: Effect.fnUntraced(function* (_clientId, response) {
      let batch: ReadonlyArray<string> | undefined;
      return yield* offerOutgoing(response, (ids) => {
        batch = ids;
      }).pipe(
        Effect.tapError((error) => {
          const fail = options.onOutgoingResponseFailure;
          if (response._tag !== "Exit" || fail === undefined) return Effect.void;
          return batch === undefined
            ? fail(acpRequestIdentity(response.requestId), error)
            : Effect.forEach(batch, (id) => fail(id, error), { discard: true });
        }),
        Effect.orDie,
      );
    }),
    end: Effect.fn("RpcServer.Protocol.end")(function (_clientId) {
      return Ref.update(outgoingWriterState, (state) => ({ ...state, intentionalEnd: true })).pipe(
        Effect.andThen(Queue.end(outgoing)),
      );
    }),
    clientIds: Effect.succeed(new Set([0])),
    initialMessage: Effect.succeedNone,
    supportsAck: true,
    supportsTransferables: false,
    codecFor: parserFactory.codecFor,
    supportsSpanPropagation: true,
    supportsNotifications: true,
  });

  // JSON-RPC notifications carry no `id`. Encoding a Request without `isNotification`
  // emits an `id`, which real agents (Grok CLI) parse as a malformed request and silently drop.
  const sendNotification = Effect.fn("sendNotification")(function* (
    method: string,
    payload: unknown,
  ) {
    yield* ensureActive;
    yield* logProtocol({
      direction: "outgoing",
      stage: "decoded",
      payload: { _tag: "Notification", tag: method, payload },
    });
    const exit = encodeJsonRpcNotification({ jsonrpc: "2.0", method, params: payload });
    if (Exit.isFailure(exit)) {
      return yield* AcpError.AcpProtocolParseError.fromEncodingError(
        method,
        undefined,
        Cause.squash(exit.cause),
      );
    }
    const encoded = `${exit.value}\n`;
    yield* logProtocol({ direction: "outgoing", stage: "raw", payload: encoded });
    yield* ensureActive;
    // FIFO queue admission preserves wire ordering against later requests
    // (a session/prompt sent after session/cancel cannot overtake it).
    yield* Queue.offer(outgoing, { payload: encoded }).pipe(
      Effect.mapError(
        (cause) =>
          new AcpError.AcpTransportError({
            detail: "Failed to queue an outgoing ACP notification",
            cause,
          }),
      ),
      Effect.filterOrFail(
        (accepted) => accepted,
        () =>
          new AcpError.AcpTransportError({
            detail: "The ACP output queue was closed before accepting a notification",
            cause: "Output queue closed",
          }),
      ),
    );
  });

  const sendRequest = Effect.fn("sendRequest")(function* (method: string, payload: unknown) {
    yield* ensureActive;
    const requestId = yield* Ref.modify(
      nextRequestId,
      (current) => [current, current + 1] as const,
    );
    const deferred = yield* Deferred.make<unknown, AcpError.AcpError>();
    return yield* Effect.acquireUseRelease(
      Ref.update(extPending, (pending) =>
        new Map(pending).set(acpRequestIdentity(requestId), { deferred, method }),
      ),
      () =>
        offerOutgoing({
          _tag: "Request",
          id: requestId,
          tag: method,
          payload,
          headers: [],
        }).pipe(Effect.andThen(Deferred.await(deferred))),
      () => removeExtPending(requestId),
    );
  });

  return {
    clientProtocol,
    serverProtocol,
    get incoming() {
      if (!rawNotifications) return Stream.empty;
      return Stream.fromPull(
        Effect.succeed(
          Queue.take(rawNotifications).pipe(
            Effect.map(({ notification, lineLength }) => {
              rawNotificationsJsonLength -= lineLength;
              return [notification] as const;
            }),
          ),
        ),
      );
    },
    request: sendRequest,
    notify: sendNotification,
  } satisfies AcpPatchedProtocol;
});

const isProtocolError = Schema.is(AcpSchema.Error);
