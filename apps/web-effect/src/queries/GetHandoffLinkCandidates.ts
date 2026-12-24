import { handoffLinkCandidates } from "@t3tools/client-runtime/handoff-request";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as Environments from "../services/Environments.ts";
import * as T3Connect from "../services/T3Connect.ts";

export const HandoffLinkCandidate = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  urls: Schema.Array(Schema.String),
});
export type HandoffLinkCandidate = typeof HandoffLinkCandidate.Type;

/**
 * apps/web HandoffRequestCard's `linkable`: machines this client is connected to that the
 * thread's environment could link to and then move the thread to. Empty when this session may
 * not create links on the thread's environment; each machine needs a session there that may mint
 * a pairing code. Machines already linked are the caller's to drop: they come back as options.
 */
export class GetHandoffLinkCandidates extends Query.Service<GetHandoffLinkCandidates>()(
  "thread/GetHandoffLinkCandidates",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Array(HandoffLinkCandidate),
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId }) =>
        Effect.gen(function* () {
          const mayLinkHere = yield* environments.sessionGrants(environmentId).pipe(
            Effect.map((grants) => grants.scopes.includes(AuthAccessWriteScope)),
            Effect.orElseSucceed(() => false),
          );
          if (!mayLinkHere) return [];
          const machines = handoffLinkCandidates(yield* connect.linkableMachines).filter(
            (machine) => machine.environmentId !== environmentId,
          );
          const mintable = yield* Effect.forEach(
            machines,
            (machine) => connect.canMintPeerPairingCode(machine.environmentId),
            { concurrency: "unbounded" },
          );
          return machines.flatMap((machine, index) =>
            mintable[index] === true
              ? [
                  {
                    environmentId: machine.environmentId,
                    label: machine.label,
                    urls: [...machine.urls],
                  },
                ]
              : [],
          );
        });
    }),
  );
}
