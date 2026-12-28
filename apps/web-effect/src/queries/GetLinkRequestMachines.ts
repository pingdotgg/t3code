import { MarkedText } from "@t3tools/client-runtime/errors";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { AgentsPeerLinksTag } from "../domain/settings/AgentsModel.ts";
import * as SettingsAgentsApi from "../services/SettingsAgentsApi.ts";
import * as T3Connect from "../services/T3Connect.ts";
import { environmentRouter } from "./environment.ts";

export const LinkRequestMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  machine: EnvironmentMachineKind,
  connected: Schema.Boolean,
  connectOnly: Schema.Boolean,
  /** The thread's environment already has a link to it, which the agent can use as it is. */
  linked: Schema.Boolean,
  urls: Schema.Array(Schema.String),
  /** This client's own session there may create the pairing code, so none is pasted. */
  mintable: Schema.Boolean,
});
export type LinkRequestMachine = typeof LinkRequestMachine.Type;

/**
 * apps/web LinkRequestCard's useLinkableMachines: the user's other machines the thread's
 * environment could link to, each with whether it is linked there already and whether this
 * client can create its pairing code.
 */
export class GetLinkRequestMachines extends Query.Service<GetLinkRequestMachines>()(
  "thread/GetLinkRequestMachines",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Array(LinkRequestMachine),
    staleTime: "15 seconds",
    tags: [AgentsPeerLinksTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      const route = yield* environmentRouter<SettingsAgentsApi.SettingsAgentsApi>();
      return ({ environmentId }) =>
        Effect.gen(function* () {
          // apps/web lists the machines without their links when the environment can't say.
          const links = yield* route
            .effect(
              environmentId,
              Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (api) => api.peerLinkSummaries),
            )
            .pipe(Effect.orElseSucceed(() => []));
          const machines = yield* connect.linkableMachinesFor({ environmentId, links });
          const mintable = yield* Effect.forEach(
            machines,
            (machine) =>
              machine.urls.length === 0
                ? Effect.succeed(false)
                : connect.canMintPeerPairingCode(machine.environmentId),
            { concurrency: "unbounded" },
          );
          return machines.map((machine, index) => ({
            environmentId: machine.environmentId,
            label: machine.label,
            machine: machine.machine,
            connected: machine.connected,
            connectOnly: machine.connectOnly,
            linked: machine.linked,
            urls: [...machine.urls],
            mintable: mintable[index] === true,
          }));
        });
    }),
  );
}

const ConnectionPresentation = Schema.Struct({
  phase: Schema.Literals([
    "available",
    "offline",
    "connecting",
    "reconnecting",
    "connected",
    "error",
    "unsupported",
  ]),
  error: Schema.NullOr(Schema.String),
  i18nError: Schema.optionalKey(MarkedText),
  traceId: Schema.NullOr(Schema.String),
  awaitingApproval: Schema.optionalKey(Schema.Literal(true)),
  signInMissing: Schema.optionalKey(Schema.Literal(true)),
});

export const LinkMachineState = Schema.Struct({
  environmentId: EnvironmentId,
  enabled: Schema.Boolean,
  connection: ConnectionPresentation,
  access: Schema.Literals(["granted", "denied", "pending"]),
});
export type LinkMachineState = typeof LinkMachineState.Type;

/**
 * apps/web LinkPairingWait's live view of each saved machine: on or off, its connection, and
 * whether this client may create its pairing code once connected.
 */
export class LiveLinkMachineStates extends Query.StreamService<LiveLinkMachineStates>()(
  "thread/LiveLinkMachineStates",
  { success: Schema.Array(LinkMachineState) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () => connect.linkMachineStates;
    }),
  );
}
