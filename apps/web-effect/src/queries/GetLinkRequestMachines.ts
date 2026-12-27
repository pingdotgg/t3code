import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as T3Connect from "../services/T3Connect.ts";

export const LinkRequestMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  machine: EnvironmentMachineKind,
  connected: Schema.Boolean,
  connectOnly: Schema.Boolean,
  urls: Schema.Array(Schema.String),
  /** This client's own session there may create the pairing code, so none is pasted. */
  mintable: Schema.Boolean,
});
export type LinkRequestMachine = typeof LinkRequestMachine.Type;

/**
 * apps/web LinkRequestCard's useLinkableMachines: the user's other machines the thread's
 * environment could link to, each with whether this client can create its pairing code.
 */
export class GetLinkRequestMachines extends Query.Service<GetLinkRequestMachines>()(
  "thread/GetLinkRequestMachines",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Array(LinkRequestMachine),
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId }) =>
        Effect.gen(function* () {
          const machines = (yield* connect.linkableMachines).filter(
            (machine) => machine.environmentId !== environmentId,
          );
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
            urls: [...machine.urls],
            mintable: mintable[index] === true,
          }));
        });
    }),
  );
}
