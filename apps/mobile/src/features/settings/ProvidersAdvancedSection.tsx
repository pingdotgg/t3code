import {
  autoUpdateTargets,
  compactSnoozedTargets,
  idleCompactionOptions,
  idleCompactionShortLabel,
  idleCompactionTargets,
  statusCheckLabel,
  statusCheckOptions,
  statusCheckPatch,
  statusCheckTargets,
} from "@t3tools/client-runtime/provider-advanced";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { idleCompactionPatch, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { ScopedSettingChoice } from "./components/ScopedSettingChoice";
import { ScopedSettingSwitch } from "./components/ScopedSettingSwitch";
import { SettingsSection } from "./components/SettingsSection";

const update = ({ environmentId }: ProvidersEnvironment, patch: ServerSettingsPatch) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch } },
    { reportFailure: false },
  );

/** What every provider shares, for all environments in scope at once. */
export function ProvidersAdvancedSection({
  online,
}: {
  readonly online: ReadonlyArray<ProvidersEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  // The write starts from the environment's settings now, not when the row last rendered.
  const current = (environment: ProvidersEnvironment) =>
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environment.environmentId)) ??
    environment.config!.settings;
  const checks = statusCheckTargets(online);
  if (checks.length === 0) return null;
  return (
    <SettingsSection
      title={gt({ context: "settings section" })`Advanced`}
      separated
      footer={gt`For Claude threads over 200,000 tokens. “Before cache expires” is in beta.`}
    >
      <ScopedSettingSwitch
        label={gt`Automatic updates`}
        description={gt`While no agent is working`}
        targets={autoUpdateTargets(online)}
        write={(environment, on) => update(environment, { autoUpdateProviders: on })}
      />
      <ScopedSettingChoice
        label={gt`Status checks`}
        targets={checks}
        options={statusCheckOptions(checks)}
        text={(seconds) => statusCheckLabel(seconds, m)}
        write={(environment, seconds) =>
          update(environment, statusCheckPatch(current(environment), seconds))
        }
      />
      <ScopedSettingChoice
        label={gt`Compact idle threads`}
        targets={idleCompactionTargets(online)}
        options={idleCompactionOptions(online)}
        text={(mode) => idleCompactionShortLabel(mode, m)}
        write={(environment, mode) =>
          update(environment, idleCompactionPatch(current(environment), mode))
        }
      />
      <ScopedSettingSwitch
        label={gt`Compact snoozed threads`}
        description={gt`Before cache expires`}
        targets={compactSnoozedTargets(online)}
        write={(environment, on) => update(environment, { compactSnoozedThreads: on })}
      />
    </SettingsSection>
  );
}
