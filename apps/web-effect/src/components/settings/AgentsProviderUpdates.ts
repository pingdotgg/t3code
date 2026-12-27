import * as Command from "effect/ui/Command";
import * as Query from "effect/ui/Query";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import {
  countUpdatedProviders,
  type ProviderUpdateOutcome,
} from "../../domain/updates/updateEverything.logic.ts";
import { UpdateFleet, type FleetMachine } from "../../services/desktop/UpdateFleet.ts";

/**
 * Every connected machine with its one-click provider updates, for apps/web's "Update all".
 * The fleet spans environments, so the query takes no environment.
 */
export const ProviderUpdateMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  providerUpdates: Schema.Array(
    Schema.Struct({ driver: ProviderDriverKind, instanceId: ProviderInstanceId }),
  ),
});
export type ProviderUpdateMachine = typeof ProviderUpdateMachine.Type;

/** The machines "Update all" would update, as apps/web's useProviderUpdates lists them. */
const updatableMachines = (machines: ReadonlyArray<FleetMachine>) =>
  machines.filter((machine) => machine.connected && machine.providerUpdates.length > 0);

export class LiveProviderUpdateMachines extends Query.StreamService<LiveProviderUpdateMachines>()(
  "settings-agents/LiveProviderUpdateMachines",
  { args: {}, success: Schema.Array(ProviderUpdateMachine) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return () =>
        fleet.machines.pipe(
          Stream.map((machines) =>
            updatableMachines(machines).map(({ environmentId, label, providerUpdates }) => ({
              environmentId,
              label,
              providerUpdates,
            })),
          ),
        );
    }),
  );
}

/** Each connected machine with the providers it could not check, for apps/web's UncheckedProvidersNote. */
export class LiveUncheckedProviders extends Query.StreamService<LiveUncheckedProviders>()(
  "settings-agents/LiveUncheckedProviders",
  {
    args: {},
    success: Schema.Array(Schema.Struct({ label: Schema.String, names: Schema.String })),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return () =>
        fleet.machines.pipe(
          Stream.map((machines) =>
            machines.map(({ label, uncheckedProviders }) => ({ label, names: uncheckedProviders })),
          ),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        );
    }),
  );
}

/** apps/web's tooltip line per machine: "Machine: Codex, Claude". */
export const updatableMachineLine = (machine: ProviderUpdateMachine) =>
  `${machine.label}: ${machine.providerUpdates
    .map((candidate) => PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver)
    .join(", ")}`;

export interface ProviderUpdateToast {
  readonly variant: "success" | "error";
  readonly title: string;
  readonly description: string;
}

/** apps/web's getProviderUpdateRunToastView, over the fleet's run outcomes. */
export function providerUpdateToast(
  outcomes: ReadonlyArray<ProviderUpdateOutcome>,
  m: M,
): ProviderUpdateToast | null {
  const settled = outcomes.filter((outcome) => outcome.status !== "interrupted");
  if (settled.length === 0) return null;
  const failures = settled.flatMap((outcome) =>
    outcome.status === "failed" ? [outcome.line] : [],
  );
  if (failures.length === 0) {
    const count = countUpdatedProviders(settled);
    return {
      variant: "success",
      title:
        count === 1
          ? m(msg("Provider updated"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`${{ count }} providers updated`,
                  other: part`${{ count }} providers updated`,
                },
              )}`,
            ),
      description:
        count === 1
          ? m(msg("New sessions will use the updated provider."))
          : m(msg("New sessions will use the updated providers.")),
    };
  }
  return {
    variant: "error",
    title:
      failures.length < settled.length
        ? m(
            msg`${plural(
              { total: settled.length },
              {
                one: part`${{ failed: failures.length }} of ${{ total: settled.length }} provider updates failed`,
                other: part`${{ failed: failures.length }} of ${{ total: settled.length }} provider updates failed`,
              },
            )}`,
          )
        : settled.length === 1
          ? m(msg("Provider update failed"))
          : m(msg("Provider updates failed")),
    description: failures.join("\n"),
  };
}

/** Runs every one-click provider update on every connected machine at once. */
export class UpdateAllProviders extends Command.Service<UpdateAllProviders>()(
  "settings/ProvidersSettings/UpdateAllProviders",
  {
    args: { locale: Schema.String },
    success: Schema.NullOr(
      Schema.Struct({
        variant: Schema.Literals(["success", "error"]),
        title: Schema.String,
        description: Schema.String,
      }),
    ),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return ({ locale }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const machines = yield* fleet.machines.pipe(
            Stream.runHead,
            Effect.map(Option.getOrElse((): ReadonlyArray<FleetMachine> => [])),
          );
          const outcomes = yield* Effect.forEach(
            updatableMachines(machines).flatMap((machine) =>
              machine.providerUpdates.map((candidate) =>
                fleet.updateProvider(machine, candidate, m),
              ),
            ),
            (run) => run,
            { concurrency: "unbounded" },
          );
          return providerUpdateToast(outcomes, m);
        });
    }),
  );
}
