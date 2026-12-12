import { useAtomValue } from "@effect/atom-react";
import { loadPreferenceForWeight } from "@t3tools/client-runtime/load-balancing";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { newChatTargetsAtom } from "../newChat/newChatContext.ts";
import { ChoiceRow, Note, ToggleRow } from "./controls.tsx";

const PREFERENCES = [
  { value: 100, label: msg("Prefer") },
  { value: 50, label: msg({ context: "load balancing preference" })`Normal` },
  { value: 25, label: msg("Less often") },
  { value: 0, label: msg("Manual only") },
] as const;

/** apps/mobile's Load balancing settings: Auto balance and each machine's preference. */
export function LoadBalancingSection() {
  const m = useMessages();
  const targets = useAtomValue(newChatTargetsAtom);
  const enabled = useAtomValue(preferencesAtom, (p) => p.loadBalancingEnabled);
  const weights = useAtomValue(preferencesAtom, (p) => p.loadBalancingWeights);
  const [expanded, setExpanded] = useState<string | null>(null);
  if (targets.length < 2) return null;
  return (
    <View layout={{ gap: 8 }}>
      <GroupedSection title={m(msg("Load balancing"))}>
        <ToggleRow
          title={m(msg("Automatically balance load"))}
          value={enabled}
          onChange={(loadBalancingEnabled) => void savePreferences({ loadBalancingEnabled })}
        />
        {(enabled ? targets : []).flatMap(({ environmentId, label }) => {
          const selected = loadPreferenceForWeight(weights[environmentId]);
          const open = expanded === environmentId;
          return [
            <GroupedRow
              key={environmentId}
              title={label}
              detail={m(PREFERENCES.find((option) => option.value === selected)!.label)}
              onPress={() => setExpanded(open ? null : environmentId)}
            />,
            ...(open
              ? PREFERENCES.map((option) => (
                  <ChoiceRow
                    key={`${environmentId}:${option.value}`}
                    title={m(option.label)}
                    selected={selected === option.value}
                    onPress={() =>
                      void savePreferences({
                        loadBalancingWeights: { ...weights, [environmentId]: option.value },
                      })
                    }
                  />
                ))
              : []),
          ];
        })}
      </GroupedSection>
      <Note>
        {m(
          msg(
            "New threads in shared projects start on the machine with the most free CPU and memory, weighted by each machine's preference.",
          ),
        )}
      </Note>
    </View>
  );
}
