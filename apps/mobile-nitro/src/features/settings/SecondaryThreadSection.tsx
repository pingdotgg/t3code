import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { msg } from "gt-i18n";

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

const sameSelection = (left: ModelSelection | null, right: ModelSelection | null) =>
  left === null || right === null ? left === right : modelSelectionsEqual(left, right);

function SecondaryModelRow(props: {
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget<SettingsTarget>>;
  readonly disabled: boolean;
  readonly onChange: (selection: ModelSelection | null) => void;
}) {
  const m = useMessages();
  const environmentId = props.targets[0]?.environment.environmentId ?? null;
  const saved = props.targets[0]?.settings.secondaryModelSelection ?? null;
  const mixed = props.targets.some(
    (target) => !sameSelection(target.settings.secondaryModelSelection, saved),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const summary = useModelSummary(
    findModelOption(config, buildModelOptions(config, saved, null), saved),
    saved,
  );
  const label = m(msg("Secondary model"));
  const defaultLabel = m(msg("Default model"));
  const value = mixed
    ? m(msg({ context: "values differ across targets" })`Mixed`)
    : saved === null
      ? defaultLabel
      : [summary.label, summary.effortLabel].filter(Boolean).join(" · ");
  const pick = (id: string) => {
    if (id === "default") {
      if (mixed || saved !== null) props.onChange(null);
    } else if (environmentId !== null) {
      openModelPickerForDraft({
        environmentId,
        projectId: null,
        selection: mixed ? null : saved,
        onSelectModel: props.onChange,
      });
    }
  };
  return (
    <ValueRow
      label={label}
      value={value}
      chevron="down"
      disabled={props.disabled}
      menu={
        <MenuOverlay
          accessibilityTitle={label}
          items={[
            { id: "default", title: defaultLabel, group: "", on: !mixed && saved === null },
            { id: "choose", title: m(msg("Choose model")), group: "", on: false },
          ]}
          onSelect={pick}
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
  readonly disabled: boolean;
  readonly managedReason: string | undefined;
  readonly onChange: (selection: ModelSelection | null) => void;
}) {
  const m = useMessages();
  const hasMachines = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.size > 1,
  );
  return (
    <GroupedSection
      separated
      footer={props.managedReason ?? m(msg("Starts a new thread without a project."))}
    >
      <SecondaryModelRow
        targets={props.targets}
        disabled={props.disabled}
        onChange={props.onChange}
      />
      {hasMachines ? <SecondaryMachineRow /> : null}
    </GroupedSection>
  );
}
