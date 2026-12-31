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
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScopedSettingChoice } from "./ScopedSettingChoice.tsx";
import { ScopedSettingSwitch } from "./ScopedSettingSwitch.tsx";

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
  const m = useMessages();
  // The write starts from the environment's settings now, not when the row last rendered.
  const current = (environment: ProvidersEnvironment) =>
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environment.environmentId)) ??
    environment.config!.settings;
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
          update(environment, statusCheckPatch(current(environment), seconds))
        }
      />
      <ScopedSettingChoice
        label={m(msg("Compact idle threads"))}
        targets={idleCompactionTargets(online)}
        options={idleCompactionOptions(online)}
        text={(mode) => idleCompactionShortLabel(mode, m)}
        write={(environment, mode) =>
          update(environment, idleCompactionPatch(current(environment), mode))
        }
      />
      <ScopedSettingSwitch
        title={m(msg("Compact snoozed threads"))}
        description={m(msg("Before cache expires"))}
        targets={compactSnoozedTargets(online)}
        write={(environment, on) => update(environment, { compactSnoozedThreads: on })}
      />
    </GroupedSection>
  );
}
