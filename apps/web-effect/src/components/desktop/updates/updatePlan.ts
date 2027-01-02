import * as Schema from "effect/Schema";
import { uncheckedProvidersNote } from "@t3tools/client-runtime/provider-update-all";
import type { M } from "gt-i18n";

import type { ChannelSwitchRelease } from "../../../domain/updates/trackSwitch.ts";
import type { FleetMachine } from "../../../services/desktop/UpdateFleet.ts";
import {
  collectChannelSwitchTargets,
  collectRestartingMachines,
  collectServerUpdateTargets,
  describeUpdateEverything,
  resolveFleetTargetVersion,
  type UpdateEverythingRun,
} from "../../../domain/updates/updateEverything.logic.ts";

// apps/web's useUpdateEverything without the hook: what a run would do with the machines as
// they are now. Components derive it in render; the start command derives it again on confirm.

export function planUpdateEverything(input: {
  readonly machines: ReadonlyArray<FleetMachine>;
  /** The version this app installs in the run, or null when it stays. */
  readonly localUpdateVersion: string | null;
  readonly appVersion: string;
  /** The newest release on this app's track, looked up when the run starts. */
  readonly registryVersion?: string | null | undefined;
  /** Moves the fleet to this release's track instead of updating it. */
  readonly channelSwitch?: ChannelSwitchRelease | undefined;
  readonly m: M;
}) {
  const { machines, m, channelSwitch } = input;
  const targetVersion = resolveFleetTargetVersion(
    input.localUpdateVersion ?? input.appVersion,
    input.registryVersion ?? null,
  );
  // The connection error is a marked msg or plain text; resolve it once for the skip reasons.
  const resolved = machines.map((machine) => ({
    ...machine,
    connectionError: machine.connectionError == null ? null : m(machine.connectionError),
  }));
  const {
    targets: servers,
    skipped,
    hasRefusal,
  } = channelSwitch
    ? { ...collectChannelSwitchTargets(resolved, channelSwitch, m), hasRefusal: false }
    : collectServerUpdateTargets(resolved, targetVersion, m);
  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = servers.filter((server) => server.trackOnly !== true);
  const restarts = collectRestartingMachines(machines, moving, input.localUpdateVersion !== null);
  // A track switch moves app and servers only; provider updates stay a separate choice.
  const providerMachines = channelSwitch
    ? []
    : machines.flatMap((machine) =>
        machine.providerUpdates.length > 0
          ? [
              {
                environmentId: machine.environmentId,
                label: machine.label,
                candidates: machine.providerUpdates,
              },
            ]
          : [],
      );
  const view = describeUpdateEverything(
    {
      localVersion: input.localUpdateVersion,
      localMachines: machines.filter((machine) => machine.hostedByThisApp),
      servers: moving,
      skipped,
      providerMachines,
    },
    m,
  );
  return {
    ...view,
    hasUpdates: servers.length > 0 || providerMachines.length > 0,
    hasRefusedServer: hasRefusal,
    // A track switch moves app and servers only, so what providers could not check is moot.
    uncheckedProvidersNote: channelSwitch
      ? null
      : uncheckedProvidersNote(
          machines.map((machine) => ({ label: machine.label, names: machine.uncheckedProviders })),
          m,
        ),
    servers,
    restarts,
    providerMachines,
    stageable: servers
      .filter(
        (server) =>
          machines.find((machine) => machine.environmentId === server.environmentId)?.serverConfig
            ?.environment.capabilities.serverUpdateStaging === true,
      )
      .map((server) => server.environmentId),
  };
}

export type UpdateEverythingPlanView = ReturnType<typeof planUpdateEverything>;

/** Model fields for fleet data; models holding them set `restore: false`. */
export const FleetMachinesSchema = Schema.declare(
  (input: unknown): input is ReadonlyArray<FleetMachine> => Array.isArray(input),
);
export const UpdateRunSchema = Schema.declare(
  (input: unknown): input is UpdateEverythingRun | null =>
    input === null || (typeof input === "object" && "machines" in input),
);
