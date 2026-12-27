import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as RpcClientError from "effect/rpc/RpcClientError";

import * as AcpSchema from "../_generated/schema.gen.ts";
import * as AcpError from "../errors.ts";
const isError = Schema.is(AcpSchema.Error);
const isAcpError = Schema.is(AcpError.AcpError);

export const callRpc = <A>(
  method: string,
  effect: Effect.Effect<A, RpcClientError.RpcClientError | AcpSchema.Error>,
): Effect.Effect<A, AcpError.AcpError> =>
  effect.pipe(
    Effect.catchIf(isError, (error) =>
      Effect.fail(AcpError.AcpRequestError.fromProtocolError(error, { method })),
    ),
    Effect.catchTags({
      RpcClientError: (cause) =>
        Effect.fail(
          cause.reason._tag === "RpcClientDefect" && isAcpError(cause.reason.cause)
            ? cause.reason.cause
            : new AcpError.AcpTransportError({
                operation: "call-rpc",
                method,
                cause,
              }),
        ),
    }),
  );

export const isolateNotificationHandler = <E, R>(effect: Effect.Effect<void, E, R>) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasDies(cause)
        ? Effect.logError("ACP notification handler failed", cause)
        : Effect.void,
    ),
  );

export const runHandler = Effect.fnUntraced(function* <A, B, Args extends ReadonlyArray<unknown>>(
  handler: ((payload: A, ...args: Args) => Effect.Effect<B, AcpError.AcpError>) | undefined,
  payload: A,
  method: string,
  ...args: Args
) {
  if (!handler) {
    return yield* Effect.fail(AcpError.AcpRequestError.methodNotFound(method).toProtocolError());
  }
  return yield* handler(payload, ...args).pipe(
    Effect.tapDefect((defect) =>
      Effect.logError(`ACP request handler failed for '${method}'`, defect),
    ),
    Effect.mapError((error) =>
      AcpError.AcpRequestError.fromCoreHandlerError(error, method).toProtocolError(),
    ),
  );
});

export function decodeExtRequestRegistration<A, I>(
  method: string,
  payload: Schema.Codec<A, I>,
  handler: (
    payload: A,
    context: { readonly requestId: string; readonly method: string },
  ) => Effect.Effect<unknown, AcpError.AcpError>,
) {
  return (
    params: unknown,
    context: { readonly requestId: string; readonly method: string },
  ): Effect.Effect<unknown, AcpError.AcpError> =>
    Schema.decodeUnknownEffect(payload)(params).pipe(
      Effect.mapError((error) => AcpError.AcpRequestError.invalidExtensionPayload(method, error)),
      Effect.flatMap((decoded) => handler(decoded, context)),
    );
}

export function decodeExtNotificationRegistration<A, I>(
  method: string,
  payload: Schema.Codec<A, I>,
  handler: (payload: A) => Effect.Effect<void, AcpError.AcpError>,
) {
  return (params: unknown): Effect.Effect<void, AcpError.AcpError> =>
    Schema.decodeUnknownEffect(payload)(params).pipe(
      Effect.mapError((error) =>
        AcpError.AcpProtocolParseError.fromSchemaError(
          "decode-notification-payload",
          method,
          error,
        ),
      ),
      Effect.flatMap((decoded) => handler(decoded)),
    );
}

const encoder = new TextEncoder();

const JsonRpcId = Schema.Union([Schema.Number, Schema.String]);
const JsonRpcHeaders = Schema.Array(Schema.Unknown);

export const jsonRpcRequest = <A, I>(method: string, params: Schema.Codec<A, I>) =>
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: JsonRpcId,
    method: Schema.Literal(method),
    params,
    headers: JsonRpcHeaders.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  });

export const jsonRpcNotification = <A, I>(method: string, params: Schema.Codec<A, I>) =>
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    method: Schema.Literal(method),
    params,
  });

export const jsonRpcResponse = <A, I>(result: Schema.Codec<A, I>) =>
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: JsonRpcId,
    result,
  });

export const encodeJsonl = <A, I>(schema: Schema.Codec<A, I>, value: A) =>
  Effect.map(Schema.encodeEffect(Schema.fromJsonString(schema))(value), (encoded) =>
    encoder.encode(`${encoded}\n`),
  );

// The `sessionUpdate` literal every input a variant accepts carries, if there is one.
const sessionUpdateKind = (ast: SchemaAST.AST): string | undefined => {
  if (SchemaAST.isObjects(ast)) {
    const kind = ast.propertySignatures.find((property) => property.name === "sessionUpdate")?.type;
    return kind && SchemaAST.isLiteral(kind) && typeof kind.literal === "string"
      ? kind.literal
      : undefined;
  }
  if (!SchemaAST.isUnion(ast) || ast.types.length === 0) return undefined;
  const kinds = new Set(ast.types.map(sessionUpdateKind));
  const [kind] = kinds;
  return kinds.size === 1 ? kind : undefined;
};

export const groupV2SessionUpdateVariants = () => {
  const byKind = new Map<string, Array<SchemaAST.AST>>();
  const catchAll: Array<SchemaAST.AST> = [];
  const sessionUpdate = AcpSchema.SessionUpdate.ast.thunk();
  for (const variant of SchemaAST.isUnion(sessionUpdate) ? sessionUpdate.types : [sessionUpdate]) {
    const kind = sessionUpdateKind(variant);
    if (kind === undefined) catchAll.push(variant);
    else byKind.set(kind, [...(byKind.get(kind) ?? []), variant]);
  }
  return { byKind, catchAll };
};
