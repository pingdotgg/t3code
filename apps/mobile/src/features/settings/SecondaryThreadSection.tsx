import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { formatModelSelectionEffort } from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { Platform } from "react-native";

import { findSelectedModel } from "../../lib/modelOptions";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const AUTOMATIC_MACHINE = "automatic";

/** The model and machine of the secondary no-project shortcut. Each machine has its own models. */
export function SecondaryThreadSection(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly writable: ReadonlySet<EnvironmentId>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const writeSettings = useSettingsWriter();
  const serverConfigs = useServerConfigs();
  const defaultModel = gt`Default model`;
  return (
    <SettingsSection
      separated
      title={gt`New threads`}
      footer={
        managedSettingReason(props.targets, ["secondaryModelSelection"], m) ??
        gt`${{ shortcut: Platform.OS === "ios" ? "⌥⌘P" : "Ctrl+Alt+P" }} starts a new thread without a project.`
      }
    >
      {props.targets.map((target) => {
        const { environmentId, label, serverConfig } = target.environment;
        const saved = serverConfig.settings.secondaryModelSelection;
        const provider = serverConfigs
          .get(environmentId)
          ?.providers.find((candidate) => candidate.instanceId === saved?.instanceId);
        const model = saved ? findSelectedModel(provider, saved.model) : null;
        const editable =
          props.writable.has(environmentId) &&
          !isManagedSettingPath(serverConfig.managedPolicy, "secondaryModelSelection");
        return (
          <SettingsSelectRow
            key={environmentId}
            label={
              props.targets.length === 1 ? gt`Secondary model` : gt`Secondary model · ${{ label }}`
            }
            value={
              saved === null
                ? defaultModel
                : [
                    (model && provider && resolveModelShortName(model, provider.driver)) ||
                      (model?.name ?? saved.model),
                    formatModelSelectionEffort(saved, provider?.models),
                  ]
                    .filter(Boolean)
                    .join(" · ")
            }
            actions={
              editable
                ? [
                    {
                      id: "default",
                      title: defaultModel,
                      state: saved === null ? "on" : undefined,
                    },
                    { id: "choose", title: gt`Choose model` },
                  ]
                : []
            }
            onSelect={(id) => {
              if (id === "choose") {
                navigation.navigate("SettingsSecondaryModel", { environmentId });
              } else if (saved !== null) {
                void writeSettings(
                  [target],
                  [{ environmentId, patch: { secondaryModelSelection: null } }],
                );
              }
            }}
          />
        );
      })}
      <SecondaryMachineRow />
    </SettingsSection>
  );
}

function SecondaryMachineRow() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  if (environments.length < 2 || !AsyncResult.isSuccess(preferences)) return null;
  const automatic = gt({ context: "secondary machine follows other threads" })`Automatic`;
  const selected = environments.find(
    (entry) => entry.environmentId === preferences.value.secondaryThreadEnvironmentId,
  );
  return (
    <SettingsSelectRow
      label={gt`Secondary machine`}
      value={selected?.label ?? automatic}
      actions={[
        {
          id: AUTOMATIC_MACHINE,
          title: automatic,
          state: selected === undefined ? "on" : undefined,
        },
        ...environments.map((entry) => ({
          id: entry.environmentId,
          title: entry.label,
          state: entry === selected ? ("on" as const) : undefined,
        })),
      ]}
      onSelect={(id) =>
        void savePreferences({
          secondaryThreadEnvironmentId:
            environments.find((entry) => entry.environmentId === id)?.environmentId ?? null,
        })
      }
    />
  );
}
