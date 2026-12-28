import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { BotFallbackModels } from "../bots/BotFallbackModels";
import { Switch } from "../ui/switch";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Whether threads move to another provider on a limit, and in which order. */
export function ProviderFailoverSettings({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(settings, providers, null, "");
  const enabled = settings.providerFailoverEnabled;
  return (
    <SettingsSection {...setting("provider-failover")}>
      <SettingsRow
        serverScoped
        title={gt`Switch provider automatically when a limit is hit`}
        description={gt`When a thread's provider hits a usage, rate or credit limit, or its sign-in expires, the thread continues on the next provider with its context, and switches back once the limit resets.`}
        settingKeys={["providerFailoverEnabled"]}
        control={
          <Switch
            checked={enabled}
            disabled={readOnly}
            onCheckedChange={(checked) =>
              updateSettings({ providerFailoverEnabled: Boolean(checked) })
            }
            aria-label={gt`Switch provider automatically when a limit is hit`}
          />
        }
      >
        {enabled ? (
          <BotFallbackModels
            environmentId={environmentId}
            disabled={readOnly}
            fallbacks={settings.providerFailoverModelSelections}
            primaryInstanceId={null}
            instanceEntries={instanceEntries}
            modelOptionsByInstance={modelOptionsByInstance}
            isUsable={(instanceId) =>
              instanceEntries.some((entry) => entry.instanceId === instanceId && entry.enabled)
            }
            unusableReason={gt`This provider is turned off.`}
            onChange={(providerFailoverModelSelections) =>
              updateSettings({ providerFailoverModelSelections })
            }
            copy={{
              title: <T>Fallback order</T>,
              empty: (
                <T>
                  Threads switch to your other signed-in providers, on each one's default model. Add
                  models to choose the order and model.
                </T>
              ),
              listed: (
                <T>
                  Threads try these in order, skipping their own provider and any that are limited.
                  Bots keep their own fallback lists.
                </T>
              ),
            }}
          />
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
