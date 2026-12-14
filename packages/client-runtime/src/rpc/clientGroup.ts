import {
  OrchestrationShellStreamItemBase,
  OrchestrationThreadShell,
  ORCHESTRATION_WS_METHODS,
  RpcScopeAuthorization,
  withCompactShellStreamItemWire,
  WsOrchestrationSubscribeShellRpc,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { RpcSchema } from "effect/rpc";
import * as Schema from "effect/Schema";
import * as SchemaParser from "effect/SchemaParser";

import { sameData } from "../state/sameData.ts";

const decodeThreadShell = SchemaParser.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationThreadShell),
);

// Covers every thread that updates while an agent runs; older entries only cost a redecode.
const REMEMBERED_THREAD_SHELLS = 64;
const lastDecodedThreadShells = new Map<
  unknown,
  { readonly wire: unknown; readonly thread: OrchestrationThreadShell }
>();

/**
 * The server resends unchanged thread shells, and decoding one costs tens of milliseconds on a
 * mid-range phone. A payload equal to the last one for its thread reuses that decoded value.
 */
const ThreadShellReusingUnchanged = Schema.declareConstructor<
  OrchestrationThreadShell,
  typeof OrchestrationThreadShell.Encoded
>()(
  [],
  () => (wire, _ast, options) => {
    const id = Predicate.hasProperty(wire, "id") ? wire.id : undefined;
    const last = lastDecodedThreadShells.get(id);
    if (last !== undefined && sameData(last.wire, wire)) return Effect.succeed(last.thread);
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
  OrchestrationShellStreamItemBase.mapMembers((members) =>
    members.map((member) =>
      "thread" in member.fields && member.fields.thread === OrchestrationThreadShell
        ? Schema.Struct({ ...member.fields, thread: ThreadShellReusingUnchanged })
        : member,
    ),
  ),
);

/** `WsRpcGroup` as the client decodes it: shell stream thread updates reuse unchanged decodes. */
export const WsRpcClientGroup = WsRpcGroup.omit(ORCHESTRATION_WS_METHODS.subscribeShell)
  .add(
    WsOrchestrationSubscribeShellRpc.setSuccess(
      RpcSchema.Stream(ShellStreamItem, WsOrchestrationSubscribeShellRpc.successSchema.error),
    ),
  )
  .middleware(RpcScopeAuthorization);
