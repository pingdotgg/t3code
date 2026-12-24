import {
  autoUpdateTargets,
  idleCompactionOptions,
  idleCompactionShortLabel,
  idleCompactionTargets,
  statusCheckLabel,
  statusCheckOptions,
  statusCheckPatch,
  statusCheckTargets,
} from "@t3tools/client-runtime/provider-advanced";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { idleCompactionPatch } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";

import { ScopedSettingChoice } from "./components/ScopedSettingChoice";
import { ScopedSettingSwitch } from "./components/ScopedSettingSwitch";
import { SettingsSection } from "./components/SettingsSection";
import { saveEnvironmentSettings } from "./useSettingsWriter";
import type { EnvironmentSettingsChange } from "@t3tools/client-runtime/state/scoped-settings-writer";

const update = ({ environmentId }: ProvidersEnvironment, change: EnvironmentSettingsChange) =>
  saveEnvironmentSettings(environmentId, change);

/** What every provider shares, for all environments in scope at once. */
export function ProvidersAdvancedSection({
  online,
}: {
  readonly online: ReadonlyArray<ProvidersEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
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
          update(environment, (latest) => statusCheckPatch(latest, seconds))
        }
      />
      <ScopedSettingChoice
        label={gt`Compact idle threads`}
        targets={idleCompactionTargets(online)}
        options={idleCompactionOptions(online)}
        text={(mode) => idleCompactionShortLabel(mode, m)}
        write={(environment, mode) =>
          update(environment, (latest) => idleCompactionPatch(latest, mode))
        }
      />
    </SettingsSection>
  );
}
