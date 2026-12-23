import {
  OrchestrationV2ShellStreamItemBase,
  OrchestrationV2ThreadShell,
  ORCHESTRATION_V2_WS_METHODS,
  RpcScopeAuthorization,
  withCompactShellStreamItemWire,
  WsOrchestrationV2SubscribeShellRpc,
  WS_RPCS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { type Rpc, RpcGroup, RpcSchema } from "effect/rpc";
import * as Schema from "effect/Schema";
import * as SchemaParser from "effect/SchemaParser";

import { sameData } from "../state/sameData.ts";

let cachedDecodeThreadShell:
  | ReturnType<
      typeof SchemaParser.decodeUnknownEffect<
        ReturnType<typeof Schema.toCodecJson<typeof OrchestrationV2ThreadShell>>
      >
    >
  | undefined;
const getDecodeThreadShell = () =>
  (cachedDecodeThreadShell ??= SchemaParser.decodeUnknownEffect(
    Schema.toCodecJson(OrchestrationV2ThreadShell),
  ));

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
    if (last !== undefined && sameData(last.wire, wire)) return Effect.succeed(last.thread);
    return Effect.map(getDecodeThreadShell()(wire, options), (thread) => {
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

/** The shell subscription as the client decodes it: unchanged thread updates reuse their decode. */
export const makeSubscribeShellClientRpc = () =>
  WsOrchestrationV2SubscribeShellRpc.setSuccess(
    RpcSchema.Stream(ShellStreamItem, WsOrchestrationV2SubscribeShellRpc.successSchema.error),
  );

const buildClientRpc = (tag: keyof typeof WS_RPCS) =>
  RpcGroup.make<ReadonlyArray<Rpc.Any>>(
    tag === ORCHESTRATION_V2_WS_METHODS.subscribeShell
      ? makeSubscribeShellClientRpc()
      : WS_RPCS[tag](),
  )
    .middleware(RpcScopeAuthorization)
    .requests.get(tag);

const clientRpcs = new Map<string, Rpc.Any>();

export const isWsRpcTag = (tag: PropertyKey): tag is keyof typeof WS_RPCS =>
  Object.hasOwn(WS_RPCS, tag);

/**
 * An RPC as the client calls it, built on first use: building all of them blocks a slow phone for
 * hundreds of milliseconds.
 */
export const wsClientRpc = (tag: string): Rpc.Any | undefined => {
  let rpc = clientRpcs.get(tag);
  if (rpc === undefined && isWsRpcTag(tag)) {
    rpc = buildClientRpc(tag);
    if (rpc !== undefined) clientRpcs.set(tag, rpc);
  }
  return rpc;
};
