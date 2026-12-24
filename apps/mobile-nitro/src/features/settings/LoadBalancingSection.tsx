import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { useAtomValue } from "@effect/atom-react";
import { LOAD_PREFERENCES, loadPreferenceForWeight } from "@t3tools/client-runtime/load-balancing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ToggleRow, ValueRow } from "./controls.tsx";

/** Lets this device start new threads on the project's least busy machine. */
export function LoadBalancingSection(props: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}) {
  const m = useMessages();
  const { loadBalancingEnabled, loadBalancingWeights } = useAtomValue(preferencesAtom);
  const symbolOf = useEnvironmentSymbol();
  return (
    <GroupedSection
      title={m(msg("Load balancing"))}
      footer={m(msg("New threads start on the project's least busy machine."))}
    >
      <ToggleRow
        icon="arrow.left.arrow.right"
        title={m(msg("Automatically balance load"))}
        value={loadBalancingEnabled}
        onChange={(enabled) => void savePreferences({ loadBalancingEnabled: enabled })}
      />
      {loadBalancingEnabled
        ? props.environments.map(({ environmentId, label }) => {
            const selected = loadPreferenceForWeight(loadBalancingWeights[environmentId]);
            return (
              <ValueRow
                key={environmentId}
                icon={symbolOf(environmentId)}
                label={label}
                value={m(LOAD_PREFERENCES.find(({ value }) => value === selected)?.label ?? "")}
                chevron="down"
                menu={
                  <MenuOverlay
                    accessibilityTitle={label}
                    items={LOAD_PREFERENCES.map((preference) => ({
                      id: String(preference.value),
                      title: m(preference.label),
                      group: "preference",
                      on: preference.value === selected,
                    }))}
                    onSelect={(id) =>
                      void savePreferences({
                        loadBalancingWeights: {
                          ...readPreferences().loadBalancingWeights,
                          [environmentId]: Number(id),
                        },
                      })
                    }
                  />
                }
              />
            );
          })
        : null}
    </GroupedSection>
  );
}
