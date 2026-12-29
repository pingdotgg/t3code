import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { openModelPickerForDraft, useModelSummary } from "../modelPicker/ModelPicker.tsx";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import { ValueRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** One machine's row: each machine has its own models. */
function SecondaryModelRow(props: {
  readonly target: ScopedMobileSettingsTarget<SettingsTarget>;
  readonly label: string;
  readonly disabled: boolean;
  readonly onChange: (
    environmentId: EnvironmentId,
    selection: ModelSelection | null,
  ) => Promise<boolean>;
}) {
  const m = useMessages();
  const { environmentId } = props.target.environment;
  const saved = props.target.settings.secondaryModelSelection;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const summary = useModelSummary(
    findModelOption(config, buildModelOptions(config, saved, null), saved),
    saved,
  );
  const defaultLabel = m(msg("Default model"));
  const save = (selection: ModelSelection | null) => props.onChange(environmentId, selection);
  return (
    <ValueRow
      label={props.label}
      value={
        saved === null
          ? defaultLabel
          : [summary.label, summary.effortLabel].filter(Boolean).join(" · ")
      }
      chevron="down"
      disabled={props.disabled}
      menu={
        <MenuOverlay
          accessibilityTitle={props.label}
          items={[
            { id: "default", title: defaultLabel, group: "", on: saved === null },
            { id: "choose", title: m(msg("Choose model")), group: "", on: false },
          ]}
          onSelect={(id) => {
            if (id === "default") {
              if (saved !== null) void save(null);
              return;
            }
            openModelPickerForDraft({
              environmentId,
              projectId: null,
              selection: saved,
              onSelectModel: save,
            });
          }}
        />
      }
    />
  );
}

/** Kept on this device, unlike the model, which each environment saves. */
function SecondaryMachineRow() {
  const m = useMessages();
  const symbolOf = useEnvironmentSymbol();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const chosenId = useAtomValue(preferencesAtom, (p) => p.secondaryThreadEnvironmentId);
  const machines = Array.from(presentations, ([environmentId, { entry }]) => ({
    environmentId,
    label: entry.target.label,
  }));
  const chosen = machines.find((machine) => machine.environmentId === chosenId);
  const label = m(msg("Secondary machine"));
  const automatic = m(msg({ context: "secondary machine follows other threads" })`Automatic`);
  const save = (secondaryThreadEnvironmentId: EnvironmentId | null) =>
    void savePreferences({ secondaryThreadEnvironmentId });
  return (
    <ValueRow
      label={label}
      value={chosen?.label ?? automatic}
      chevron="down"
      menu={
        <MenuOverlay
          accessibilityTitle={label}
          items={[
            { id: "automatic", title: automatic, group: "", on: chosen === undefined },
            ...machines.map((machine) => ({
              id: machine.environmentId,
              title: machine.label,
              systemImage: symbolOf(machine.environmentId),
              group: "",
              on: machine === chosen,
            })),
          ]}
          onSelect={(id) =>
            save(machines.find((machine) => machine.environmentId === id)?.environmentId ?? null)
          }
        />
      }
    />
  );
}

/** The model, and on this device the machine, of threads the secondary-model shortcut starts. */
export function SecondaryThreadSection(props: {
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget<SettingsTarget>>;
  readonly disabledFor: (target: ScopedMobileSettingsTarget<SettingsTarget>) => boolean;
  readonly managedReason: string | undefined;
  readonly onChange: (
    environmentId: EnvironmentId,
    selection: ModelSelection | null,
  ) => Promise<boolean>;
}) {
  const m = useMessages();
  const hasMachines = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.size > 1,
  );
  return (
    <GroupedSection
      separated
      footer={
        props.managedReason ??
        m(
          msg`${{ shortcut: Platform.OS === "ios" ? "⌥⌘P" : "Ctrl+Alt+P" }} starts a new thread without a project.`,
        )
      }
    >
      {props.targets.map((target) => (
        <SecondaryModelRow
          key={target.environment.environmentId}
          target={target}
          label={
            props.targets.length === 1
              ? m(msg("Secondary model"))
              : m(msg`Secondary model · ${{ label: target.environment.label }}`)
          }
          disabled={props.disabledFor(target)}
          onChange={props.onChange}
        />
      ))}
      {hasMachines ? <SecondaryMachineRow /> : null}
    </GroupedSection>
  );
}
