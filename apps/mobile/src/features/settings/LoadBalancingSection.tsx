import { useEnvironmentSymbol } from "../../components/EnvironmentMachineSymbol";
import { useAtomValue } from "@effect/atom-react";
import { LOAD_PREFERENCES, loadPreferenceForWeight } from "@t3tools/client-runtime/load-balancing";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

/** Lets this device start new threads on the project's least busy machine. */
export function LoadBalancingSection(props: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
  }>;
}) {
  const gt = useGT();
  const m = useMessages();
  const stored = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const preferences = AsyncResult.isSuccess(stored) ? stored.value : null;
  const enabled = preferences?.loadBalancingEnabled === true;
  const symbolOf = useEnvironmentSymbol();
  const change = async (input: Parameters<typeof save>[0]) => {
    const result = await save(input);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not save load balancing`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      );
    }
  };
  return (
    <SettingsSection
      title={gt`Load balancing`}
      footer={gt`New threads start on the project's least busy machine.`}
    >
      <ListToggleRow
        icon="arrow.left.arrow.right"
        label={gt`Automatically balance load`}
        value={enabled}
        disabled={preferences === null}
        onValueChange={(loadBalancingEnabled) => void change({ loadBalancingEnabled })}
      />
      {enabled
        ? props.environments.map(({ environmentId, environmentLabel }) => {
            const selected = loadPreferenceForWeight(
              preferences?.loadBalancingWeights?.[environmentId],
            );
            return (
              <SettingsSelectRow
                key={environmentId}
                icon={symbolOf(environmentId)}
                label={environmentLabel}
                value={m(LOAD_PREFERENCES.find(({ value }) => value === selected)?.label ?? "")}
                actions={LOAD_PREFERENCES.map(({ value, label }) => ({
                  id: String(value),
                  title: m(label),
                  state: value === selected ? ("on" as const) : undefined,
                }))}
                onSelect={(id) =>
                  void change({
                    transform: (current) => ({
                      loadBalancingWeights: {
                        ...current.loadBalancingWeights,
                        [environmentId]: Number(id),
                      },
                    }),
                  })
                }
              />
            );
          })
        : null}
    </SettingsSection>
  );
}
