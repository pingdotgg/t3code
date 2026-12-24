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
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScopedSettingChoice } from "./ScopedSettingChoice.tsx";
import { ScopedSettingSwitch } from "./ScopedSettingSwitch.tsx";
import { saveEnvironmentSettings } from "./settingsWriter.ts";
import type { EnvironmentSettingsChange } from "@t3tools/client-runtime/state/scoped-settings-writer";

const update = ({ environmentId }: ProvidersEnvironment, change: EnvironmentSettingsChange) =>
  saveEnvironmentSettings(environmentId, change);

/** What every provider shares, for all environments in scope at once. */
export function ProvidersAdvancedSection({
  online,
}: {
  readonly online: ReadonlyArray<ProvidersEnvironment>;
}) {
  const m = useMessages();
  const checks = statusCheckTargets(online);
  if (checks.length === 0) return null;
  return (
    <GroupedSection
      title={m(msg({ context: "settings section" })`Advanced`)}
      separated
      footer={m(msg("For Claude threads over 200,000 tokens. “Before cache expires” is in beta."))}
    >
      <ScopedSettingSwitch
        title={m(msg("Automatic updates"))}
        description={m(msg("While no agent is working"))}
        targets={autoUpdateTargets(online)}
        write={(environment, on) => update(environment, { autoUpdateProviders: on })}
      />
      <ScopedSettingChoice
        label={m(msg("Status checks"))}
        targets={checks}
        options={statusCheckOptions(checks)}
        text={(seconds) => statusCheckLabel(seconds, m)}
        write={(environment, seconds) =>
          update(environment, (latest) => statusCheckPatch(latest, seconds))
        }
      />
      <ScopedSettingChoice
        label={m(msg("Compact idle threads"))}
        targets={idleCompactionTargets(online)}
        options={idleCompactionOptions(online)}
        text={(mode) => idleCompactionShortLabel(mode, m)}
        write={(environment, mode) =>
          update(environment, (latest) => idleCompactionPatch(latest, mode))
        }
      />
    </GroupedSection>
  );
}
