import { useAtomValue } from "@effect/atom-react";
import {
  describeModelSetting,
  type ModelSettingKey,
  offersPickedModel,
  skipTargetsWithoutModel,
  UNSET_MODEL_LABELS,
  unsetModelSetting,
} from "@t3tools/client-runtime/settings-models";
import {
  isSavingModelPick,
  pendingModelPicksAtom,
} from "@t3tools/client-runtime/pending-model-picks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { ValueRow } from "./controls.tsx";
import { savePickedModel, useModelPickTargets } from "./modelPicks.ts";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** Picks out the targets that a save leaves as they are. */
export type KeepsSetting = (target: ScopedMobileSettingsTarget) => boolean;

// An alert opened over the model sheet would leave with it.
const SHEET_CLOSE_MS = 600;

const providersAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    (JSON.parse(environmentIds) as ReadonlyArray<EnvironmentId>).map((environmentId) =>
      get(serverEnvironment.providersValueAtom(environmentId)),
    ),
  ).pipe(Atom.withLabel(`nitro:settings-providers:${environmentIds}`)),
);

/** The model saved on every target, opening the picker. */
export function ModelSettingRow(props: {
  readonly icon: string;
  readonly setting: ModelSettingKey;
  readonly label: string;
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly disabled: boolean;
  /** Another save is running. A model that is itself being saved can still be changed. */
  readonly saving: boolean;
  readonly onChange: (patch: ServerSettingsPatch, keeps?: KeepsSetting) => Promise<boolean>;
}) {
  const m = useMessages();
  const { setting } = props;
  const targets = useModelPickTargets(props.targets);
  const savingPick = isSavingModelPick(useAtomValue(pendingModelPicksAtom), setting);
  const providers = useAtomValue(
    providersAtom(JSON.stringify(targets.map(({ environment }) => environment.environmentId))),
  );
  const modelTargets = targets.map(({ environment, projectId, settings }, index) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    projectId,
    settings,
    providers: providers[index] ?? null,
  }));
  const { selection, unset, value, note } = describeModelSetting(modelTargets, setting, m);
  // The picker stays open over later renders. Its picks are checked for and saved to the
  // environments selected by then.
  const latest = useRef({ targets, modelTargets, onChange: props.onChange });
  useLayoutEffect(() => {
    latest.current = { targets, modelTargets, onChange: props.onChange };
  });
  const save = (next: ModelSelection | null, keeps: KeepsSetting = () => false) => {
    const current = latest.current;
    void savePickedModel({
      targets: current.targets.filter((target) => !keeps(target)),
      setting,
      selection: next,
      save: () => current.onChange({ [setting]: next }, keeps),
    });
  };
  const shown = targets[0];
  const shownModels = modelTargets[0];
  const textGeneration = setting === "textGenerationModelSelection";
  return (
    <ValueRow
      icon={props.icon}
      label={props.label}
      value={value}
      {...(note === null ? {} : { line: note })}
      chevron="right"
      disabled={props.disabled || (props.saving && !savingPick)}
      onPress={() => {
        if (shown === undefined || shownModels === undefined) return;
        openModelPickerForDraft({
          environmentId: shown.environment.environmentId,
          projectId: shown.projectId,
          selection,
          textGeneration,
          noModel: {
            label: m(UNSET_MODEL_LABELS[setting]),
            selected: unset,
            onSelect: () => save(unsetModelSetting(setting)),
          },
          onSelectModel: (next) => {
            const { keeps, note } = skipTargetsWithoutModel(
              latest.current.modelTargets,
              offersPickedModel({ shown: shownModels, selection: next, textGeneration }),
              m,
            );
            save(next, ({ environment, projectId }) =>
              keeps({ environmentId: environment.environmentId, projectId }),
            );
            if (note !== null) setTimeout(() => alert(note, ""), SHEET_CLOSE_MS);
          },
        });
      }}
    />
  );
}
