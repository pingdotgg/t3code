import { useAtomValue } from "@effect/atom-react";
import {
  type DeviceSourceMember,
  type DeviceSourceProbes,
  deviceSourceRows,
} from "@t3tools/client-runtime/device-sources";
import { settingSecretSources } from "@t3tools/client-runtime/secret-request";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";

import { deviceEnvironment } from "../../state/device";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useScopedServerSettings } from "./useScopedServerSettings";
import { useSettingsWriter } from "./useSettingsWriter";
import { planEnvironmentPatches } from "@t3tools/client-runtime/state/scoped-server-settings";

const deviceStatesAtom = Atom.family((key: string) => {
  const ids = JSON.parse(key) as EnvironmentId[];
  return Atom.make((get) =>
    ids.map((environmentId) =>
      AsyncResult.getOrElse(
        get(deviceEnvironment.state({ environmentId, input: {} })),
        () => undefined,
      ),
    ),
  );
});

async function answer<A>(result: Promise<AtomCommandResult<A, unknown>>): Promise<A> {
  const settled = await result;
  if (settled._tag === "Failure") throw squashAtomCommandFailure(settled);
  return settled.value;
}

/** Devices on everything the Settings filter selects, and what can be done with them. */
export function useDeviceSources() {
  const m = useMessages();
  const scoped = useScopedServerSettings();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const save = useSettingsWriter();
  const { projectLabel } = scoped;
  // A project can be checked out twice on one environment, which has its devices once.
  const targets = scoped.targets.filter(
    (target, index) =>
      scoped.targets.findIndex(
        ({ environment }) => environment.environmentId === target.environment.environmentId,
      ) === index,
  );
  const states = useAtomValue(
    deviceStatesAtom(JSON.stringify(targets.map(({ environment }) => environment.environmentId))),
  );
  const members = targets.map(({ environment }, index): DeviceSourceMember => ({
    environmentId: environment.environmentId,
    label: environment.label,
    machine: resolveEnvironmentMachineKind(environment.serverConfig),
    settings: environment.serverConfig.settings,
    simlockLocked: isManagedSettingPath(
      environment.serverConfig.managedPolicy,
      "simlockDeviceHosts",
    ),
    state: states[index],
  }));
  const list = useAtomCommand(deviceEnvironment.list, { reportFailure: false });
  const configure = useAtomCommand(deviceEnvironment.configure, { reportFailure: false });
  const testHost = useAtomCommand(deviceEnvironment.testHost, { reportFailure: false });
  const easAccount = useAtomCommand(deviceEnvironment.easAccount, { reportFailure: false });
  const simlockIdentity = useAtomCommand(deviceEnvironment.simlockIdentity, {
    reportFailure: false,
  });
  const probes: DeviceSourceProbes = {
    testHost: (environmentId, input) => answer(testHost({ environmentId, input })),
    easAccount: (environmentId, input) => answer(easAccount({ environmentId, input })),
    simlockIdentity: (environmentId, input) => answer(simlockIdentity({ environmentId, input })),
  };
  return {
    ...scoped,
    /** Hosts belong to an environment, so a project can only look at them. */
    lockedReason: scoped.lockedReason,
    projectSelected: projectLabel !== null,
    members,
    rows: deviceSourceRows(members, {}, m),
    supports: {
      eas: states.some((state) => state?.supportsEasHosts),
      simlock:
        states.some((state) => state?.supportsSimlockHosts) &&
        members.some((member) => !member.simlockLocked),
    },
    list,
    configure,
    probes,
    secretSources: (environmentId: EnvironmentId, saved: SettingsSecretValue) =>
      settingSecretSources(configs.get(environmentId), saved, m),
    writeHosts: (
      writes: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly patch: ServerSettingsPatch;
      }>,
    ) =>
      save(
        targets.map(({ environment }) => environment),
        (current) =>
          planEnvironmentPatches(
            current,
            (id) => writes.find(({ environmentId }) => environmentId === id)?.patch ?? null,
            m,
          ),
      ),
  };
}
