import { useAtomValue } from "@effect/atom-react";
import {
  describeModelSetting,
  type ModelSettingKey,
  offersPickedModel,
  skipTargetsWithoutModel,
  UNSET_MODEL_LABELS,
  unsetModelSetting,
} from "@t3tools/client-runtime/settings-models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { ValueRow } from "./controls.tsx";
import type { ScopedSettings } from "./useScopedSettingsTargets.ts";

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
  readonly page: ScopedSettings;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const { setting, page } = props;
  const { targets } = page.availability([setting]);
  const providers = useAtomValue(
    providersAtom(JSON.stringify(targets.map(({ environmentId }) => environmentId))),
  );
  const modelTargets = targets.map(({ environmentId, label, projectId, settings }, index) => ({
    environmentId,
    label,
    projectId,
    settings,
    providers: providers[index] ?? null,
  }));
  const { selection, unset, value, note } = describeModelSetting(modelTargets, setting, m);
  // The picker stays open over later renders. Its picks are checked for and saved to the
  // environments selected by then.
  const latest = useRef({ modelTargets, write: page.write });
  useLayoutEffect(() => {
    latest.current = { modelTargets, write: page.write };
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
            onSelect: () => void latest.current.write({ [setting]: unsetModelSetting(setting) }),
          },
          onSelectModel: (next) => {
            const current = latest.current;
            const { refuses, note } = skipTargetsWithoutModel(
              current.modelTargets,
              offersPickedModel({ shown: shownModels, selection: next, textGeneration }),
              m,
            );
            void current.write({ [setting]: next }, refuses);
            if (note !== null) setTimeout(() => alert(note, ""), SHEET_CLOSE_MS);
          },
        });
      }}
    />
  );
}
