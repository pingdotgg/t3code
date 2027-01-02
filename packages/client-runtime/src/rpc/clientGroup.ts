import {
  OrchestrationV2ShellStreamItemBase,
  OrchestrationV2ThreadShell,
  ORCHESTRATION_V2_WS_METHODS,
  withCompactShellStreamItemWire,
} from "@t3tools/contracts/orchestrationV2";
import {
  RpcScopeAuthorization,
  WS_METHODS,
  WsOrchestrationV2SubscribeShellRpc,
  WsRpcGroup,
  WsSubscribeServerConfigRpc,
} from "@t3tools/contracts/rpc";
import { ServerConfigStreamEvent } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import * as SchemaParser from "effect/SchemaParser";

import { keepSentServerSettings } from "../platform/serverConfigDigest.ts";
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

const decodeServerConfigEvent = SchemaParser.decodeUnknownEffect(
  Schema.toCodecJson(ServerConfigStreamEvent),
);

/**
 * Keeps the settings JSON of a snapshot that came without its host's digest. Decoding adds
 * defaults and drops removed settings, and an older host's digest covers what it sent.
 */
const ServerConfigEventKeepingSentSettings = Schema.declareConstructor<
  ServerConfigStreamEvent,
  typeof ServerConfigStreamEvent.Encoded
>()(
  [],
  () => (wire, _ast, options) =>
    Effect.map(decodeServerConfigEvent(wire, options), (event) => {
      if (
        (event.type === "snapshot" || event.type === "compactSnapshot") &&
        event.configDigest === undefined &&
        event.config.settings !== undefined &&
        Predicate.hasProperty(wire, "config") &&
        Predicate.hasProperty(wire.config, "settings")
      ) {
        keepSentServerSettings(event.config.settings, wire.config.settings);
      }
      return event;
    }),
  { toCodecJson: () => undefined },
);

/**
 * `WsRpcGroup` as the client decodes it: shell stream thread updates reuse unchanged decodes, and
 * config snapshots keep the settings JSON they came with.
 */
export const WsRpcClientGroup = WsRpcGroup.omit(
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  WS_METHODS.subscribeServerConfig,
)
  .add(
    WsOrchestrationV2SubscribeShellRpc.setSuccess(
      RpcSchema.Stream(ShellStreamItem, WsOrchestrationV2SubscribeShellRpc.successSchema.error),
    ),
  )
  .add(
    WsSubscribeServerConfigRpc.setSuccess(
      RpcSchema.Stream(
        ServerConfigEventKeepingSentSettings,
        WsSubscribeServerConfigRpc.successSchema.error,
      ),
    ),
  )
  .middleware(RpcScopeAuthorization);
