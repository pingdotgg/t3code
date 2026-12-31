import { useAtomValue } from "@effect/atom-react";
import {
  describeModelSetting,
  type ModelSettingKey,
  offersPickedModel,
  isPickedModelSuperseded,
  type ModelSettingTarget,
  type PickedModel,
  pickModel,
  pickTargetId,
  skipTargetsWithoutModel,
  UNSET_MODEL_LABELS,
  unsetModelSetting,
  withPickedModel,
} from "@t3tools/client-runtime/settings-models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { ValueRow } from "./controls.tsx";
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

const modelTargetId = ({ environmentId, projectId }: ModelSettingTarget) =>
  pickTargetId(environmentId, projectId);

/** The model saved on every target, opening the picker. */
export function ModelSettingRow(props: {
  readonly icon: string;
  readonly setting: ModelSettingKey;
  readonly label: string;
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly disabled: boolean;
  /** Resolves whether the save landed. */
  readonly onChange: (patch: ServerSettingsPatch, keeps?: KeepsSetting) => Promise<boolean>;
}) {
  const m = useMessages();
  const { setting, targets } = props;
  const providers = useAtomValue(
    providersAtom(JSON.stringify(targets.map(({ environment }) => environment.environmentId))),
  );
  const savedTargets: ReadonlyArray<ModelSettingTarget> = targets.map(
    ({ environment, projectId, settings }, index) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      projectId,
      settings,
      providers: providers[index] ?? null,
    }),
  );
  // Shown ahead of the server, on the row and in a reopened picker.
  const [picked, setPicked] = useState<PickedModel | null>(null);
  if (isPickedModelSuperseded(picked, savedTargets, setting, modelTargetId)) setPicked(null);
  const modelTargets = withPickedModel(savedTargets, setting, modelTargetId, picked);
  const { selection, unset, value, note } = describeModelSetting(modelTargets, setting, m);
  // The picker stays open over later renders. Its picks are checked for and saved to the
  // environments selected by then.
  const latest = useRef({ savedTargets, modelTargets, onChange: props.onChange });
  useLayoutEffect(() => {
    latest.current = { savedTargets, modelTargets, onChange: props.onChange };
  });
  const pick = (
    next: ModelSelection | null,
    keeps: (target: Pick<ModelSettingTarget, "environmentId" | "projectId">) => boolean = () =>
      false,
  ) => {
    const current = latest.current;
    const made = pickModel(current.savedTargets, setting, modelTargetId, next, keeps);
    setPicked(made);
    void current
      .onChange({ [setting]: next ?? unsetModelSetting(setting) }, ({ environment, projectId }) =>
        keeps({ environmentId: environment.environmentId, projectId }),
      )
      .then((landed) =>
        // A later pick is still to be saved, and stays shown.
        setPicked((shown) => (shown !== made ? shown : landed ? { ...made, landed: true } : null)),
      );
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
      disabled={props.disabled}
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
            onSelect: () => pick(null),
          },
          onSelectModel: (next) => {
            const current = latest.current;
            const { keeps, note } = skipTargetsWithoutModel(
              current.modelTargets,
              offersPickedModel({ shown: shownModels, selection: next, textGeneration }),
              m,
            );
            pick(next, keeps);
            if (note !== null) setTimeout(() => alert(note, ""), SHEET_CLOSE_MS);
          },
        });
      }}
    />
  );
}
