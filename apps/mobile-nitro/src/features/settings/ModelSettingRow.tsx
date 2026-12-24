import { useAtomValue } from "@effect/atom-react";
import {
  describeModelSetting,
  type ModelSettingKey,
  modelSettingRefusal,
  UNSET_MODEL_LABELS,
  unsetModelSetting,
} from "@t3tools/client-runtime/settings-models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { ValueRow } from "./controls.tsx";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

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
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  const { setting, targets } = props;
  const providers = useAtomValue(
    providersAtom(JSON.stringify(targets.map(({ environment }) => environment.environmentId))),
  );
  const modelTargets = targets.map(({ environment, projectId, settings }, index) => ({
    label: environment.label,
    projectId,
    settings,
    providers: providers[index] ?? null,
  }));
  const { selection, unset, value, note } = describeModelSetting(modelTargets, setting, m);
  // The picker stays open over later renders. Its picks are checked for and saved to the
  // environments selected by then.
  const latest = useRef({ modelTargets, onChange: props.onChange });
  useLayoutEffect(() => {
    latest.current = { modelTargets, onChange: props.onChange };
  });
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
            onSelect: () => latest.current.onChange({ [setting]: unsetModelSetting(setting) }),
          },
          refuseModel: (next) =>
            modelSettingRefusal(
              {
                targets: latest.current.modelTargets,
                shown: shownModels,
                selection: next,
                textGeneration,
              },
              m,
            ),
          onSelectModel: (next) => latest.current.onChange({ [setting]: next }),
        });
      }}
    />
  );
}
