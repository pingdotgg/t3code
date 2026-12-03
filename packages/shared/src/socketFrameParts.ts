import {
  SOCKET_BINARY_FORWARD_COMPATIBLE_ARRAY_ANNOTATION,
  SOCKET_BINARY_UNWRAPPED_AST_ANNOTATION,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as SchemaBinary from "effect/encoding/SchemaBinary";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

// Old clients omit these; old servers ignore them.
export const SOCKET_FRAME_PARTS_QUERY_PARAM = "frameParts";
export const SOCKET_ACK_WINDOW_QUERY_PARAM = "ackWindow";
export const SOCKET_RPC_CODEC_QUERY_PARAM = "rpcCodec";
export const SOCKET_RPC_CODEC_JSON = "json";
export const SOCKET_RPC_CODEC_SCHEMA_BINARY = "schema-binary";
export type SocketRpcCodec = typeof SOCKET_RPC_CODEC_JSON | typeof SOCKET_RPC_CODEC_SCHEMA_BINARY;
export const DEFAULT_SOCKET_ACK_WINDOW = 4;
export const MAX_SOCKET_ACK_WINDOW = 4;
// Half of the server's 64 KiB byte-windowed stream cap so large terminal chunks flush immediately.
export const SOCKET_ACK_BYTE_FLUSH_THRESHOLD = 32 * 1024;
// Generous ceiling above Effect's 16 MiB default for large thread snapshots and file diffs.
const SOCKET_SCHEMA_BINARY_MAX_FRAME_SIZE = 128 * 1024 * 1024;

// JSON snapshots compress ~4-6x under permessage-deflate, so 192 KiB raw UTF-8 stays around
// 32-48 KiB on the wire (under the 15s liveness timeout even on slow links) and well below
// Cloudflare/mobile frame limits while cutting split framing and DEFLATE sync flushes by 4x.
export const SOCKET_FRAME_PART_BYTES = 192 * 1024;

export function parseSocketAckWindow(value: string | null | undefined): number {
  if (value === null || value === undefined || !/^\d+$/.test(value)) return 1;
  const parsed = Number.parseInt(value, 10);
  return Math.max(1, Math.min(parsed, MAX_SOCKET_ACK_WINDOW));
}

export function parseSocketRpcCodec(value: string | null | undefined): SocketRpcCodec {
  return value === SOCKET_RPC_CODEC_SCHEMA_BINARY
    ? SOCKET_RPC_CODEC_SCHEMA_BINARY
    : SOCKET_RPC_CODEC_JSON;
}

const schemaBinaryEnvelopeEncoder = SchemaBinary.encoder(RpcMessage.EncodedSchema, {
  fingerprint: true,
});

// Copy out of SchemaBinary's shared output arena so cached control frames own their buffers.
export const SCHEMA_BINARY_PING_FRAME: Uint8Array<ArrayBuffer> = schemaBinaryEnvelopeEncoder
  .encode(RpcMessage.constPing)
  .slice();

export const SCHEMA_BINARY_PONG_FRAME: Uint8Array<ArrayBuffer> = schemaBinaryEnvelopeEncoder
  .encode(RpcMessage.constPong)
  .slice();

function mapEncoding(
  encoding: SchemaAST.Encoding | undefined,
  walk: (ast: SchemaAST.AST) => SchemaAST.AST,
): SchemaAST.Encoding | undefined {
  if (encoding === undefined) return undefined;
  const mapped = SchemaAST.mapOrSame(encoding, (link) => {
    const to = walk(link.to);
    return to === link.to ? link : new SchemaAST.Link(to, link.transformation);
  });
  return mapped === encoding ? encoding : (mapped as SchemaAST.Encoding);
}

const UNKNOWN_BINARY_VARIANT = Symbol.for("t3/socket/unknownBinaryVariant");

function preserveAstContext(
  walked: SchemaAST.AST,
  context: SchemaAST.Context | undefined,
): SchemaAST.AST {
  if (context === undefined) return walked;
  let schema: Schema.Top = Schema.make<Schema.Top>(walked);
  if (context.isOptional && schema.ast.context?.isOptional !== true) {
    schema = Schema.optionalKey(schema);
  }
  if (context.isMutable && schema.ast.context?.isMutable !== true) {
    schema = Schema.mutableKey(schema);
  }
  if (context.annotations !== undefined && schema.ast.context?.annotations === undefined) {
    schema = schema.pipe(Schema.annotateKey(context.annotations));
  }
  if (
    context.constructorDefault !== undefined &&
    schema.ast.context?.constructorDefault === undefined
  ) {
    schema = (schema as Schema.Top & { readonly "~type.constructor.default": "no-default" }).pipe(
      Schema.withConstructorDefault(context.constructorDefault),
    );
  }
  return schema.ast;
}

function stripArrayAnnotationAndContext(ast: SchemaAST.Arrays, key: string): SchemaAST.Arrays {
  const annotations =
    ast.annotations !== undefined && key in ast.annotations
      ? Object.fromEntries(Object.entries(ast.annotations).filter(([entryKey]) => entryKey !== key))
      : ast.annotations;
  return new SchemaAST.Arrays(
    ast.isMutable,
    ast.elements,
    ast.rest,
    annotations !== undefined && Object.keys(annotations).length === 0 ? undefined : annotations,
    ast.checks,
    ast.encoding,
    undefined,
    ast.encodingChecks,
  );
}

function resolveSuspend(ast: SchemaAST.AST): SchemaAST.AST {
  const seen = new Set<SchemaAST.AST>();
  let cur = ast;
  while (SchemaAST.isSuspend(cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = cur.thunk();
  }
  return cur;
}

function collectObjectSentinelKeys(ast: SchemaAST.Objects): ReadonlySet<PropertyKey> {
  const keys = new Set<PropertyKey>();
  for (const ps of ast.propertySignatures) {
    if (
      !SchemaAST.isOptional(ps.type) &&
      (SchemaAST.isLiteral(ps.type) || SchemaAST.isUniqueSymbol(ps.type))
    ) {
      keys.add(ps.name);
    }
  }
  return keys;
}

function collectArraySentinelIndices(ast: SchemaAST.Arrays): ReadonlySet<number> {
  const indices = new Set<number>();
  for (let i = 0; i < ast.elements.length; i++) {
    const element = ast.elements[i]!;
    if (
      !SchemaAST.isOptional(element) &&
      (SchemaAST.isLiteral(element) || SchemaAST.isUniqueSymbol(element))
    ) {
      indices.add(i);
    }
  }
  return indices;
}

function flattenUnionMembers(ast: SchemaAST.Union): ReadonlyArray<SchemaAST.AST> {
  const out: Array<SchemaAST.AST> = [];
  const seen = new Set<SchemaAST.AST>();
  const visit = (member: SchemaAST.AST): void => {
    const resolved = resolveSuspend(member);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    if (SchemaAST.isNever(resolved)) return;
    if (SchemaAST.isUnion(resolved)) {
      for (const inner of resolved.types) visit(inner);
      return;
    }
    if (SchemaAST.isEnum(resolved)) {
      for (const [, value] of resolved.enums) {
        out.push(new SchemaAST.Literal(value));
      }
      return;
    }
    out.push(resolved);
  };
  for (const member of ast.types) visit(member);
  return out;
}

function widenedPrimitiveKind(ast: SchemaAST.AST): string | undefined {
  switch (ast._tag) {
    case "String":
    case "TemplateLiteral":
      return "String";
    case "Number":
      return "Number";
    case "Boolean":
      return "Boolean";
    case "BigInt":
      return "BigInt";
    case "Symbol":
    case "UniqueSymbol":
      return "Symbol";
    case "Null":
      return "Null";
    case "Undefined":
    case "Void":
      return "Undefined";
    case "Unknown":
    case "Any":
    case "ObjectKeyword":
      return "Unknown";
    case "Literal":
      switch (typeof ast.literal) {
        case "string":
          return "String";
        case "number":
          return "Number";
        case "boolean":
          return "Boolean";
        case "bigint":
          return "BigInt";
        default:
          return undefined;
      }
    default:
      return undefined;
  }
}

function needsAbsenceWrapper(ast: SchemaAST.AST): boolean {
  const resolved = resolveSuspend(ast);
  if (!SchemaAST.isUnion(resolved)) return false;
  const members = flattenUnionMembers(resolved);
  let nonNullishBranches = 0;
  const seenPrimitiveKinds = new Set<string>();
  for (const member of members) {
    if (SchemaAST.isObjects(member) && collectObjectSentinelKeys(member).size > 0) return true;
    if (SchemaAST.isArrays(member) && collectArraySentinelIndices(member).size > 0) return true;
    const prim = widenedPrimitiveKind(member);
    if (prim === "Null" || prim === "Undefined") continue;
    if (prim !== undefined) {
      if (seenPrimitiveKinds.has(prim)) continue;
      seenPrimitiveKinds.add(prim);
    }
    nonNullishBranches++;
  }
  return nonNullishBranches >= 2;
}

function unionIncludesUndefined(ast: SchemaAST.AST): boolean {
  const resolved = resolveSuspend(ast);
  if (SchemaAST.isUndefined(resolved) || SchemaAST.isVoid(resolved)) return true;
  if (!SchemaAST.isUnion(resolved)) return false;
  return flattenUnionMembers(resolved).some(
    (member) => SchemaAST.isUndefined(member) || SchemaAST.isVoid(member),
  );
}

function stripUndefinedFromUnion(ast: SchemaAST.AST): SchemaAST.AST {
  if (!SchemaAST.isUnion(ast)) return ast;
  const remaining = ast.types.filter(
    (member) => !SchemaAST.isUndefined(member) && !SchemaAST.isVoid(member),
  );
  if (remaining.length === 0) return SchemaAST.never;
  if (remaining.length === 1) return remaining[0]!;
  return new SchemaAST.Union(remaining);
}

function wrapUnionValueBox(widenedAst: SchemaAST.AST): SchemaAST.AST {
  const box = Schema.Struct({ v: Schema.optionalKey(Schema.make<Schema.Top>(widenedAst)) });
  return box.pipe(
    Schema.decodeTo(
      Schema.Unknown,
      SchemaTransformation.transform<unknown, { readonly v?: unknown }>({
        decode: (raw) => (Object.hasOwn(raw, "v") ? raw.v : UNKNOWN_BINARY_VARIANT),
        encode: (value) => ({ v: value }),
      }),
    ),
  ).ast;
}

function wrapOptionalUnionField(
  originalAst: SchemaAST.AST,
  widenedAst: SchemaAST.AST,
): SchemaAST.AST {
  const hasUndefined = unionIncludesUndefined(originalAst);
  const nonUndefined = stripUndefinedFromUnion(widenedAst);
  if (!hasUndefined) return wrapUnionValueBox(nonUndefined);
  const box = Schema.Struct({ v: Schema.optionalKey(Schema.make<Schema.Top>(nonUndefined)) });
  return Schema.Union([box, Schema.Undefined]).pipe(
    Schema.decodeTo(
      Schema.Unknown,
      SchemaTransformation.transform<unknown, { readonly v?: unknown } | undefined>({
        decode: (raw) =>
          raw === undefined ? undefined : Object.hasOwn(raw, "v") ? raw.v : UNKNOWN_BINARY_VARIANT,
        encode: (value) => (value === undefined ? undefined : { v: value }),
      }),
    ),
  ).ast;
}

function widenIndexParameter(parameter: SchemaAST.AST): SchemaAST.AST {
  if (SchemaAST.isSymbol(parameter) || SchemaAST.isUniqueSymbol(parameter)) {
    return SchemaAST.symbol;
  }
  if (SchemaAST.isUnion(parameter)) {
    const members = flattenUnionMembers(parameter);
    const hasSymbol = members.some(
      (member) => SchemaAST.isSymbol(member) || SchemaAST.isUniqueSymbol(member),
    );
    const hasString = members.some(
      (member) => !SchemaAST.isSymbol(member) && !SchemaAST.isUniqueSymbol(member),
    );
    if (hasSymbol && hasString) return new SchemaAST.Union([SchemaAST.string, SchemaAST.symbol]);
    if (hasSymbol) return SchemaAST.symbol;
  }
  return SchemaAST.string;
}

function cloneSentinelLeaf(ast: SchemaAST.AST): SchemaAST.AST {
  if (SchemaAST.isLiteral(ast)) return new SchemaAST.Literal(ast.literal);
  if (SchemaAST.isUniqueSymbol(ast)) return new SchemaAST.UniqueSymbol(ast.symbol);
  return ast;
}

// Widens an encoded ForwardCompatibleArray element AST so SchemaBinary never throws on new
// literals, unknown union variants, or evolved fields before the element Schema drops the entry.
function widenForForwardCompatibleBinary(root: SchemaAST.AST): SchemaAST.AST {
  const memo = new Map<SchemaAST.AST, SchemaAST.AST>();

  const widenObjects = (
    ast: SchemaAST.Objects,
    sentinelKeys?: ReadonlySet<PropertyKey>,
  ): SchemaAST.Objects => {
    const propertySignatures = ast.propertySignatures.map((ps) => {
      if (sentinelKeys?.has(ps.name)) {
        return new SchemaAST.PropertySignature(ps.name, cloneSentinelLeaf(ps.type));
      }
      const wasOptional = SchemaAST.isOptional(ps.type);
      const widened = widen(ps.type);
      const wrapped =
        wasOptional && needsAbsenceWrapper(ps.type)
          ? wrapOptionalUnionField(ps.type, widened)
          : widened;
      return new SchemaAST.PropertySignature(
        ps.name,
        Schema.optionalKey(Schema.make<Schema.Top>(wrapped)).ast,
      );
    });
    const indexSignatures = ast.indexSignatures.map((is) => {
      const widenedValue = widen(is.type);
      const value = needsAbsenceWrapper(is.type) ? wrapUnionValueBox(widenedValue) : widenedValue;
      return new SchemaAST.IndexSignature(widenIndexParameter(is.parameter), value);
    });
    return new SchemaAST.Objects(propertySignatures, indexSignatures);
  };

  const widenArrays = (
    ast: SchemaAST.Arrays,
    sentinelIndices?: ReadonlySet<number>,
  ): SchemaAST.AST => {
    if (sentinelIndices !== undefined && sentinelIndices.size > 0) {
      const elements = ast.elements.map((element, index) => {
        if (sentinelIndices.has(index)) return cloneSentinelLeaf(element);
        const widened = widen(element);
        const wrapped = needsAbsenceWrapper(element) ? wrapUnionValueBox(widened) : widened;
        return SchemaAST.isOptional(element)
          ? Schema.optionalKey(Schema.make<Schema.Top>(wrapped)).ast
          : wrapped;
      });
      const rest = ast.rest.map((slot) =>
        needsAbsenceWrapper(slot) ? wrapUnionValueBox(widen(slot)) : widen(slot),
      );
      return new SchemaAST.Arrays(false, elements, rest);
    }
    if (ast.elements.length === 0 && ast.rest.length === 1) {
      const slot = ast.rest[0]!;
      const widenedSlot = widen(slot);
      if (!needsAbsenceWrapper(slot)) {
        return new SchemaAST.Arrays(false, [], [widenedSlot]);
      }
      const box = Schema.Struct({ v: Schema.optionalKey(Schema.make<Schema.Top>(widenedSlot)) });
      return Schema.Array(box).pipe(
        Schema.decodeTo(
          Schema.Array(Schema.Unknown),
          SchemaTransformation.transform<
            ReadonlyArray<unknown>,
            ReadonlyArray<{ readonly v?: unknown }>
          >({
            decode: (entries) =>
              entries.map((entry) =>
                Object.hasOwn(entry, "v") ? entry.v : UNKNOWN_BINARY_VARIANT,
              ),
            encode: (values) => values.map((v) => ({ v })),
          }),
        ),
      ).ast;
    }
    const elements = ast.elements.map((element) => {
      const widened = widen(element);
      const wrapped = needsAbsenceWrapper(element) ? wrapUnionValueBox(widened) : widened;
      return SchemaAST.isOptional(element)
        ? Schema.optionalKey(Schema.make<Schema.Top>(wrapped)).ast
        : wrapped;
    });
    const rest = ast.rest.map((slot) =>
      needsAbsenceWrapper(slot) ? wrapUnionValueBox(widen(slot)) : widen(slot),
    );
    return new SchemaAST.Arrays(false, elements, rest);
  };

  const widen = (ast: SchemaAST.AST): SchemaAST.AST => {
    const cached = memo.get(ast);
    if (cached !== undefined) return cached;
    let next: SchemaAST.AST;
    switch (ast._tag) {
      case "String":
      case "TemplateLiteral":
        next = SchemaAST.string;
        break;
      case "Number":
        next = SchemaAST.number;
        break;
      case "Boolean":
        next = SchemaAST.boolean;
        break;
      case "BigInt":
        next = SchemaAST.bigInt;
        break;
      case "Symbol":
      case "UniqueSymbol":
        next = SchemaAST.symbol;
        break;
      case "Null":
        next = SchemaAST.null;
        break;
      case "Undefined":
      case "Void":
        next = SchemaAST.undefined;
        break;
      case "Never":
        next = SchemaAST.never;
        break;
      case "Unknown":
      case "Any":
      case "ObjectKeyword":
        next = SchemaAST.unknown;
        break;
      case "Literal":
        switch (typeof ast.literal) {
          case "string":
            next = SchemaAST.string;
            break;
          case "number":
            next = SchemaAST.number;
            break;
          case "boolean":
            next = SchemaAST.boolean;
            break;
          case "bigint":
            next = SchemaAST.bigInt;
            break;
        }
        break;
      case "Enum": {
        let hasString = false;
        let hasNumber = false;
        for (const [, value] of ast.enums) {
          if (typeof value === "string") hasString = true;
          else hasNumber = true;
        }
        next =
          hasString && hasNumber
            ? new SchemaAST.Union([SchemaAST.string, SchemaAST.number])
            : hasString
              ? SchemaAST.string
              : hasNumber
                ? SchemaAST.number
                : SchemaAST.never;
        break;
      }
      case "Suspend": {
        next = new SchemaAST.Suspend(() => widen(ast.thunk()));
        memo.set(ast, next);
        return next;
      }
      case "Objects":
        next = widenObjects(ast);
        break;
      case "Arrays":
        next = widenArrays(ast);
        break;
      case "Union": {
        const members = flattenUnionMembers(ast);
        const out: Array<SchemaAST.AST> = [];
        const seenPrimitives = new Set<string>();
        for (const member of members) {
          if (SchemaAST.isObjects(member)) {
            const sentinels = collectObjectSentinelKeys(member);
            if (sentinels.size > 0) {
              out.push(widenObjects(member, sentinels));
              continue;
            }
          }
          if (SchemaAST.isArrays(member)) {
            const sentinels = collectArraySentinelIndices(member);
            if (sentinels.size > 0) {
              out.push(widenArrays(member, sentinels));
              continue;
            }
          }
          const widened = widen(member);
          const prim = widenedPrimitiveKind(widened);
          if (prim !== undefined) {
            if (seenPrimitives.has(prim)) continue;
            seenPrimitives.add(prim);
          }
          out.push(widened);
        }
        next =
          out.length === 0
            ? SchemaAST.never
            : out.length === 1
              ? out[0]!
              : new SchemaAST.Union(out);
        break;
      }
      case "Declaration": {
        const typeParameters = SchemaAST.mapOrSame(ast.typeParameters, widen);
        next =
          typeParameters === ast.typeParameters &&
          ast.checks === undefined &&
          ast.encodingChecks === undefined
            ? ast
            : new SchemaAST.Declaration(
                typeParameters,
                ast.run,
                ast.annotations,
                undefined,
                undefined,
                undefined,
                undefined,
                ast.encodingRun,
              );
        break;
      }
    }
    memo.set(ast, next);
    return next;
  };

  return widen(root);
}

function buildForwardCompatibleBinaryArraySource(walkedElementAst: SchemaAST.AST): SchemaAST.AST {
  const encodedElement = SchemaAST.toEncoded(walkedElementAst);
  return widenForForwardCompatibleBinary(new SchemaAST.Arrays(false, [], [encodedElement]));
}

function unwrapBinaryAst(root: SchemaAST.AST): SchemaAST.AST {
  const memo = new Map<SchemaAST.AST, SchemaAST.AST>();
  const walk = (ast: SchemaAST.AST): SchemaAST.AST => {
    const cached = memo.get(ast);
    if (cached !== undefined) return cached;
    const unwrapped = SchemaAST.resolveAt<SchemaAST.AST>(SOCKET_BINARY_UNWRAPPED_AST_ANNOTATION)(
      ast,
    );
    if (unwrapped !== undefined && SchemaAST.isAST(unwrapped)) {
      const walked = walk(unwrapped);
      const preserved = preserveAstContext(walked, ast.context);
      memo.set(ast, preserved);
      return preserved;
    }
    if (SchemaAST.isArrays(ast)) {
      const fcElement = ast.annotations?.[SOCKET_BINARY_FORWARD_COMPATIBLE_ARRAY_ANNOTATION];
      if (fcElement !== undefined && SchemaAST.isAST(fcElement)) {
        const walkedElement = walk(fcElement);
        const binarySource = buildForwardCompatibleBinaryArraySource(walkedElement);
        // `toEncoded(ForwardCompatibleArray)` strips the element middleware; swap directly to pure wire AST.
        const isEncodedView = ast.rest.length === 1 && ast.rest[0]?.encoding === undefined;
        const next = isEncodedView
          ? preserveAstContext(SchemaAST.toEncoded(binarySource), ast.context)
          : preserveAstContext(
              SchemaAST.decodeTo(
                binarySource,
                walk(
                  stripArrayAnnotationAndContext(
                    ast,
                    SOCKET_BINARY_FORWARD_COMPATIBLE_ARRAY_ANNOTATION,
                  ),
                ),
                SchemaTransformation.passthrough(),
              ),
              ast.context,
            );
        memo.set(ast, next);
        return next;
      }
    }
    // Register first so cyclic Suspend nodes terminate cleanly.
    memo.set(ast, ast);
    let next: SchemaAST.AST = ast;
    switch (ast._tag) {
      case "Arrays": {
        const elements = SchemaAST.mapOrSame(ast.elements, walk);
        const rest = SchemaAST.mapOrSame(ast.rest, walk);
        const encoding = mapEncoding(ast.encoding, walk);
        if (elements !== ast.elements || rest !== ast.rest || encoding !== ast.encoding) {
          next = new SchemaAST.Arrays(
            ast.isMutable,
            elements,
            rest,
            ast.annotations,
            ast.checks,
            encoding,
            ast.context,
            ast.encodingChecks,
          );
        }
        break;
      }
      case "Objects": {
        const propertySignatures = SchemaAST.mapOrSame(ast.propertySignatures, (ps) => {
          const type = walk(ps.type);
          return type === ps.type ? ps : new SchemaAST.PropertySignature(ps.name, type);
        });
        const indexSignatures = SchemaAST.mapOrSame(ast.indexSignatures, (is) => {
          const type = walk(is.type);
          return type === is.type ? is : new SchemaAST.IndexSignature(is.parameter, type);
        });
        const encoding = mapEncoding(ast.encoding, walk);
        if (
          propertySignatures !== ast.propertySignatures ||
          indexSignatures !== ast.indexSignatures ||
          encoding !== ast.encoding
        ) {
          next = new SchemaAST.Objects(
            propertySignatures,
            indexSignatures,
            ast.annotations,
            ast.checks,
            encoding,
            ast.context,
            ast.encodingChecks,
          );
        }
        break;
      }
      case "Union": {
        const types = SchemaAST.mapOrSame(ast.types, walk);
        const encoding = mapEncoding(ast.encoding, walk);
        if (types !== ast.types || encoding !== ast.encoding) {
          next = new SchemaAST.Union(
            types,
            ast.options,
            ast.annotations,
            ast.checks,
            encoding,
            ast.context,
            ast.encodingChecks,
          );
        }
        break;
      }
      case "Declaration": {
        const typeParameters = SchemaAST.mapOrSame(ast.typeParameters, walk);
        const encoding = mapEncoding(ast.encoding, walk);
        if (typeParameters !== ast.typeParameters || encoding !== ast.encoding) {
          next = new SchemaAST.Declaration(
            typeParameters,
            ast.run,
            ast.annotations,
            ast.checks,
            encoding,
            ast.context,
            ast.encodingChecks,
            ast.encodingRun,
          );
        }
        break;
      }
      case "Suspend": {
        const inner = ast.thunk();
        const walked = walk(inner);
        const encoding = mapEncoding(ast.encoding, walk);
        if (walked !== inner || encoding !== ast.encoding) {
          next = new SchemaAST.Suspend(
            () => walk(ast.thunk()),
            ast.annotations,
            ast.checks,
            encoding,
            ast.context,
          );
        }
        break;
      }
      default:
        break;
    }
    memo.set(ast, next);
    return next;
  };
  return walk(root);
}

const unwrappedSchemaCache = new WeakMap<Schema.Top, Schema.Top>();

function unwrapBinarySchema<S extends Schema.Top>(schema: S): S {
  const cached = unwrappedSchemaCache.get(schema);
  if (cached !== undefined) return cached as S;
  const unwrappedAst = unwrapBinaryAst(schema.ast);
  const result =
    unwrappedAst === schema.ast ? schema : (Schema.make<Schema.Top>(unwrappedAst) as S);
  unwrappedSchemaCache.set(schema, result);
  return result;
}

export const layerSocketSchemaBinary: Layer.Layer<RpcSerialization.RpcSerialization> = Layer.effect(
  RpcSerialization.RpcSerialization,
  Effect.map(RpcSerialization.RpcSerialization, (base) =>
    RpcSerialization.RpcSerialization.of({
      ...base,
      codecFor: <S extends Schema.Top>(schema: S) => base.codecFor(unwrapBinarySchema(schema)),
    }),
  ),
).pipe(
  Layer.provide(
    RpcSerialization.layerSchemaBinary({
      maxFrameSize: SOCKET_SCHEMA_BINARY_MAX_FRAME_SIZE,
    }),
  ),
);

function isSurrogatePairAt(text: string, index: number, code: number): boolean {
  if (code < 0xd800 || code > 0xdbff || index + 1 >= text.length) return false;
  const next = text.charCodeAt(index + 1);
  return next >= 0xdc00 && next <= 0xdfff;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length;) {
    const code = text.charCodeAt(index);
    const pair = isSurrogatePairAt(text, index, code);
    bytes += pair ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    index += pair ? 2 : 1;
  }
  return bytes;
}

// No JSON message starts with a record separator. It marks every part but the last.
const PART_PREFIX = "\u001e";

// Every valid SchemaBinary frame starts with a nonzero varint frame length, so a leading
// 0x00 byte marks split binary parts with zero overhead on unsplit frames.
const BINARY_PART_MAGIC = 0x00;
const BINARY_PART_CONTINUE = 0x01;
const BINARY_PART_FINAL = 0x02;
const BINARY_PART_HEADER_BYTES = 2;

// The RPC client only counts frames that decode to messages as liveness, and
// ignores pongs, so each held-back part reads to it as one.
const PART_RECEIVED_FRAME = '{"_tag":"Pong"}';

/** Splits on the UTF-8 size the frame has on the wire, never inside a surrogate pair. */
export function splitSocketFrame(
  frame: string,
  partBytes = SOCKET_FRAME_PART_BYTES,
): Arr.NonEmptyReadonlyArray<string> {
  // UTF-8 spends at most 3 bytes on a UTF-16 code unit.
  if (frame.length * 3 <= partBytes) return [frame];
  const parts: Array<string> = [];
  let start = 0;
  let bytes = PART_PREFIX.length;
  for (let index = 0; index < frame.length;) {
    const code = frame.charCodeAt(index);
    const pair = isSurrogatePairAt(frame, index, code);
    const size = pair ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (bytes + size > partBytes) {
      parts.push(PART_PREFIX + frame.slice(start, index));
      start = index;
      bytes = PART_PREFIX.length;
    }
    bytes += size;
    index += pair ? 2 : 1;
  }
  return Arr.append(parts, frame.slice(start));
}

export function splitBinarySocketFrame(
  frame: Uint8Array,
  partBytes = SOCKET_FRAME_PART_BYTES,
): Arr.NonEmptyReadonlyArray<Uint8Array> {
  if (frame.byteLength <= partBytes) return [frame];
  const payloadBytes = Math.max(1, partBytes - BINARY_PART_HEADER_BYTES);
  const parts: Array<Uint8Array> = [];
  let offset = 0;
  while (offset + payloadBytes < frame.byteLength) {
    const slice = frame.subarray(offset, offset + payloadBytes);
    const part = new Uint8Array(BINARY_PART_HEADER_BYTES + slice.byteLength);
    part[0] = BINARY_PART_MAGIC;
    part[1] = BINARY_PART_CONTINUE;
    part.set(slice, BINARY_PART_HEADER_BYTES);
    parts.push(part);
    offset += payloadBytes;
  }
  const tail = frame.subarray(offset);
  const finalPart = new Uint8Array(BINARY_PART_HEADER_BYTES + tail.byteLength);
  finalPart[0] = BINARY_PART_MAGIC;
  finalPart[1] = BINARY_PART_FINAL;
  finalPart.set(tail, BINARY_PART_HEADER_BYTES);
  return Arr.append(parts, finalPart);
}

/** Server side: sends frames longer than one part as consecutive parts. */
export function splitLargeSocketFrames(
  socket: Socket.Socket,
  partBytes = SOCKET_FRAME_PART_BYTES,
): Socket.Socket {
  const split = (chunk: string | Uint8Array): Arr.NonEmptyReadonlyArray<string | Uint8Array> =>
    typeof chunk === "string"
      ? splitSocketFrame(chunk, partBytes)
      : splitBinarySocketFrame(chunk, partBytes);
  return Socket.make({
    reader: socket.reader,
    writer: Effect.map(socket.writer, (writer) => ({
      write: (chunk) =>
        typeof chunk === "string"
          ? writer.writeAll(splitSocketFrame(chunk, partBytes))
          : chunk instanceof Uint8Array
            ? writer.writeAll(splitBinarySocketFrame(chunk, partBytes))
            : writer.write(chunk),
      writeAll: (chunks) => writer.writeAll(Arr.flatMap(chunks, split)),
    })),
  });
}

/** Client side: joins parts back into whole frames. */
export function joinSocketFrameParts(socket: Socket.Socket): Socket.Socket {
  return Socket.make({
    reader: Effect.map(socket.reader, (reader) => {
      let pending = "";
      let pendingBinaryParts: Array<Uint8Array> = [];
      const join = (frame: string | Uint8Array): string | Uint8Array => {
        if (typeof frame === "string") {
          if (frame.startsWith(PART_PREFIX)) {
            pending += frame.slice(PART_PREFIX.length);
            return PART_RECEIVED_FRAME;
          }
          if (pending === "") return frame;
          const whole = pending + frame;
          pending = "";
          return whole;
        }
        if (frame.byteLength >= BINARY_PART_HEADER_BYTES && frame[0] === BINARY_PART_MAGIC) {
          const kind = frame[1];
          if (kind === BINARY_PART_CONTINUE) {
            pendingBinaryParts.push(frame.subarray(BINARY_PART_HEADER_BYTES));
            return SCHEMA_BINARY_PONG_FRAME;
          }
          if (kind === BINARY_PART_FINAL && pendingBinaryParts.length > 0) {
            pendingBinaryParts.push(frame.subarray(BINARY_PART_HEADER_BYTES));
            let totalBytes = 0;
            for (const part of pendingBinaryParts) totalBytes += part.byteLength;
            const whole = new Uint8Array(totalBytes);
            let offset = 0;
            for (const part of pendingBinaryParts) {
              whole.set(part, offset);
              offset += part.byteLength;
            }
            pendingBinaryParts = [];
            return whole;
          }
        }
        return frame;
      };
      return {
        upgrade: reader.upgrade,
        pull: Effect.map(reader.pull, Arr.map(join)),
      };
    }),
    writer: socket.writer,
  });
}
