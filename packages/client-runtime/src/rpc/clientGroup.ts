import {
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProjectedTurnItemJson,
  OrchestrationV2ShellStreamItemBase,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStreamItemBase,
  ORCHESTRATION_V2_WS_METHODS,
  withCompactShellStreamItemWire,
  withThreadStreamItemIdTable,
} from "@t3tools/contracts/orchestrationV2";
import {
  RpcScopeAuthorization,
  WsOrchestrationV2SubscribeShellRpc,
  WsOrchestrationV2SubscribeThreadRpc,
  WsPeerLinksSubscribeThreadRpc,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaParser from "effect/SchemaParser";

import { makeJsonRowReader } from "../platform/jsonRowReader.ts";
import { sameData } from "../state/sameData.ts";

const decodeThreadShell = SchemaParser.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadShell),
);

// Covers every thread that updates while an agent runs; older entries only cost a redecode.
const REMEMBERED_THREAD_SHELLS = 64;
const lastDecodedThreadShells = new Map<
  unknown,
  { readonly wire: unknown; readonly thread: OrchestrationV2ThreadShell }
>();

/**
 * The server resends unchanged thread shells, and decoding one costs tens of milliseconds on a
 * mid-range phone. A payload equal to the last one for its thread reuses that decoded value.
 */
const ThreadShellReusingUnchanged = Schema.declareConstructor<
  OrchestrationV2ThreadShell,
  typeof OrchestrationV2ThreadShell.Encoded
>()(
  [],
  () => (wire, _ast, options) => {
    const id = Predicate.hasProperty(wire, "id") ? wire.id : undefined;
    const last = lastDecodedThreadShells.get(id);
    if (last !== undefined && sameData(last.wire, wire)) {
      lastDecodedThreadShells.delete(id);
      lastDecodedThreadShells.set(id, last);
      return Effect.succeed(last.thread);
    }
    return Effect.map(decodeThreadShell(wire, options), (thread) => {
      lastDecodedThreadShells.delete(id);
      lastDecodedThreadShells.set(id, { wire, thread });
      if (lastDecodedThreadShells.size > REMEMBERED_THREAD_SHELLS) {
        lastDecodedThreadShells.delete(lastDecodedThreadShells.keys().next().value);
      }
      return thread;
    });
  },
  // The wire value is already JSON, so the parser above receives it undecoded.
  { toCodecJson: () => undefined },
);

const ShellStreamItem = withCompactShellStreamItemWire(
  OrchestrationV2ShellStreamItemBase.mapMembers((members) =>
    members.map((member) =>
      "thread" in member.fields && member.fields.thread === OrchestrationV2ThreadShell
        ? Schema.Struct({ ...member.fields, thread: ThreadShellReusingUnchanged })
        : member,
    ),
  ),
);

const { visibleTurnItems } = OrchestrationV2ThreadProjection.fields;
const visibleTurnItemsCodec = Schema.toCodecJson(visibleTurnItems);
const decodeVisibleTurnItems = SchemaParser.decodeUnknownEffect(visibleTurnItemsCodec);
const decodeVisibleTurnItemsExit = SchemaParser.decodeUnknownExit(visibleTurnItemsCodec);
const readVisibleTurnItem = makeJsonRowReader(OrchestrationV2ProjectedTurnItemJson);

// Trying the reader first is wasted once most rows need the codec, as when a newer server adds a
// field to each. The codec then takes the rest of the list at once.
const MAX_EXCESS_CODEC_ROWS = 8;

/** The decoded rows, or undefined when one is invalid. */
function readVisibleRows(wire: ReadonlyArray<unknown>, options: SchemaAST.ParseOptions) {
  const rows: Array<OrchestrationV2ProjectedTurnItem> = [];
  let excessCodecRows = 0;
  for (const [index, encoded] of wire.entries()) {
    const row = readVisibleTurnItem(encoded);
    if (row !== undefined) {
      excessCodecRows--;
      rows.push(row);
      continue;
    }
    const takesRest = ++excessCodecRows > MAX_EXCESS_CODEC_ROWS;
    const decoded = decodeVisibleTurnItemsExit(takesRest ? wire.slice(index) : [encoded], options);
    if (Exit.isFailure(decoded)) return undefined;
    // Can hold fewer rows: the list codec drops item types it does not know.
    rows.push(...decoded.value);
    if (takesRest) break;
  }
  return rows;
}

/**
 * An opening thread waits for all its visible rows, and the codec visits every field of each.
 * Rows in the form the server encodes skip it.
 */
const VisibleTurnItemsReadByRow = Schema.declareConstructor<
  typeof visibleTurnItems.Type,
  typeof visibleTurnItems.Encoded
>()(
  [],
  () => (wire, _ast, options) => {
    // Runs synchronously: an effect that is not already done moves the parse of the whole chunk
    // to a slower path, which costs a newly loaded client more than the codec does.
    const rows = Array.isArray(wire) ? readVisibleRows(wire, options) : undefined;
    // Decoding the whole list reports what is wrong as the contract does.
    return rows === undefined ? decodeVisibleTurnItems(wire, options) : Effect.succeed(rows);
  },
  // The wire value is already JSON, so the parser above receives it undecoded.
  { toCodecJson: () => undefined },
);

/** Reads a whole table, or leaves it to the codec when any row is not in the encoded form. */
const readTableFirst = <S extends Schema.Codec<unknown, unknown>>(table: S, json: Schema.Top) => {
  const read = makeJsonRowReader(json);
  const decode = SchemaParser.decodeUnknownEffect(Schema.toCodecJson(table));
  return Schema.declareConstructor<S["Type"], S["Encoded"]>()(
    [],
    () => (wire, _ast, options) => {
      const rows = read(wire);
      return rows === undefined ? decode(wire, options) : Effect.succeed(rows);
    },
    // The wire value is already JSON, so the parser above receives it undecoded.
    { toCodecJson: () => undefined },
  );
};

const json = OrchestrationV2ThreadProjectionJson.fields;

const ThreadStreamItem = withThreadStreamItemIdTable(
  OrchestrationV2ThreadStreamItemBase.mapMembers(([synchronized, snapshot, ...others]) => [
    synchronized,
    snapshot.mapFields((fields) => ({
      ...fields,
      projection: fields.projection.mapFields((projectionFields) => ({
        ...projectionFields,
        // The other tables that grow with a thread's turns, as the saved thread cache reads them.
        attempts: readTableFirst(projectionFields.attempts, json.attempts),
        nodes: readTableFirst(projectionFields.nodes, json.nodes),
        providerTurns: readTableFirst(projectionFields.providerTurns, json.providerTurns),
        messages: readTableFirst(projectionFields.messages, json.messages),
        checkpoints: readTableFirst(projectionFields.checkpoints, json.checkpoints),
        visibleTurnItems: VisibleTurnItemsReadByRow,
      })),
    })),
    ...others,
  ]),
);

/**
 * `WsRpcGroup` as the client decodes it: shell stream thread updates reuse unchanged decodes, and
 * thread snapshots, a linked environment's too, read the tables that grow with a thread's turns
 * without the codec.
 */
export const WsRpcClientGroup = WsRpcGroup.omit(
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  WS_METHODS.peerLinksSubscribeThread,
)
  .add(
    WsOrchestrationV2SubscribeShellRpc.setSuccess(
      RpcSchema.Stream(ShellStreamItem, WsOrchestrationV2SubscribeShellRpc.successSchema.error),
    ),
    WsOrchestrationV2SubscribeThreadRpc.setSuccess(
      RpcSchema.Stream(ThreadStreamItem, WsOrchestrationV2SubscribeThreadRpc.successSchema.error),
    ),
    WsPeerLinksSubscribeThreadRpc.setSuccess(
      RpcSchema.Stream(ThreadStreamItem, WsPeerLinksSubscribeThreadRpc.successSchema.error),
    ),
  )
  .middleware(RpcScopeAuthorization);
