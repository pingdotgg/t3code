import { useAtomValue } from "@effect/atom-react";
import {
  type DeviceSourceMember,
  type DeviceSourceProbes,
  deviceSourceRows,
} from "@t3tools/client-runtime/device-sources";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { settingSecretSources } from "@t3tools/client-runtime/secret-request";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { useMessages } from "../../i18n/messages.ts";
import { deviceEnvironment } from "../../state/device.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import { useScopedServerSettings } from "./useScopedServerSettings.ts";
import { planEnvironmentPatches } from "@t3tools/client-runtime/state/scoped-server-settings";
import { saveSettings } from "./settingsWriter.ts";

const deviceStatesAtom = Atom.family((key: string) => {
  const ids = JSON.parse(key) as EnvironmentId[];
  return Atom.make((get) =>
    ids.map((environmentId) =>
      AsyncResult.getOrElse(
        get(deviceEnvironment.state({ environmentId, input: {} })),
        () => undefined,
      ),
    ),
  ).pipe(Atom.withLabel(`nitro:device-states:${key}`));
});

/** The command's answer; rejects with why it failed. */
export async function answerOf<Input, A, E>(
  command: AtomCommand<Input, A, E>,
  input: Input,
): Promise<A> {
  const result = await runAtomCommand(appAtomRegistry, command, input, { reportFailure: false });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

const probes: DeviceSourceProbes = {
  testHost: (environmentId, input) =>
    answerOf(deviceEnvironment.testHost, { environmentId, input }),
  easAccount: (environmentId, input) =>
    answerOf(deviceEnvironment.easAccount, { environmentId, input }),
  simlockIdentity: (environmentId, input) =>
    answerOf(deviceEnvironment.simlockIdentity, { environmentId, input }),
};

/** Devices on everything the Settings filter selects, and what can be done with them. */
export function useDeviceSources() {
  const m = useMessages();
  const scoped = useScopedServerSettings();
  // A project can be checked out twice on one environment, which has its devices once.
  const environments = scoped.targets
    .map((target) => target.environment)
    .filter(
      (environment, index, all) =>
        all.findIndex((other) => other.environmentId === environment.environmentId) === index,
    );
  const states = useAtomValue(
    deviceStatesAtom(JSON.stringify(environments.map(({ environmentId }) => environmentId))),
  );
  const members = environments.map(
    ({ environmentId, label, serverConfig }, index): DeviceSourceMember => ({
      environmentId,
      label,
      machine: resolveEnvironmentMachineKind(serverConfig),
      settings: serverConfig.settings,
      simlockLocked: isManagedSettingPath(serverConfig.managedPolicy, "simlockDeviceHosts"),
      state: states[index],
    }),
  );

  /** Asks several environments at once. Resolves false, after naming those that failed. */
  const onEach = async (
    title: string,
    asked: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly ask: () => Promise<unknown>;
    }>,
  ): Promise<boolean> => {
    const failures = await Promise.all(
      asked.map(({ environmentId, ask }) =>
        ask().then(
          () => [],
          (error: unknown) => {
            const label =
              members.find((member) => member.environmentId === environmentId)?.label ??
              environmentId;
            const reason =
              error instanceof Error
                ? (errorDisplayMessage(error, m) ?? error.message)
                : String(error);
            return [`${label}: ${reason}`];
          },
        ),
      ),
    );
    const failed = failures.flat();
    if (failed.length > 0) alert(title, failed.join("\n\n"));
    return failed.length === 0;
  };

  return {
    ...scoped,
    projectSelected: scoped.projectLabel !== null,
    environments,
    members,
    rows: deviceSourceRows(members, {}, m),
    supports: {
      eas: states.some((state) => state?.supportsEasHosts),
      simlock:
        states.some((state) => state?.supportsSimlockHosts) &&
        members.some((member) => !member.simlockLocked),
    },
    probes,
    onEach,
    secretSources: (environmentId: EnvironmentId, saved: SettingsSecretValue) =>
      settingSecretSources(
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
        saved,
        m,
      ),
    writeHosts: (
      writes: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly patch: ServerSettingsPatch;
      }>,
    ) =>
      saveSettings(environments, (current) =>
        planEnvironmentPatches(
          current,
          (id) => writes.find(({ environmentId }) => environmentId === id)?.patch ?? null,
          m,
        ),
      ),
  };
}
