import { useAtomValue } from "@effect/atom-react";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { savedModelName } from "@t3tools/client-runtime/settings-models";
import {
  SOURCE_CONTROL_WRITING_STYLES,
  type SourceControlModelSetting,
  uniformWritingStyle,
} from "@t3tools/client-runtime/source-control-writing";
import { SourceControlWritingStyleMode } from "@t3tools/contracts/settings";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";

import { useEnvironmentServerConfig } from "../../../state/entities";
import { serverEnvironment } from "../../../state/server";
import { uniformMobileSetting } from "../settings-scoped-server";
import type { ScopedSettings } from "../useScopedSettingsTargets";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SettingsSelectRow } from "./SettingsSelectRow";
import { SettingSwitch } from "./SettingSwitch";

export type WritingInstructions = "sourceControlWritingStyle" | "reviewGuideInstructions";

const firstLine = (text: string) => text.trim().split("\n", 1)[0] ?? "";

/** How commits and pull requests are written, then the review guides an agent adds to them. */
export function SourceControlWritingSections(props: {
  readonly disabledFor: (key: string) => boolean;
  readonly lockNote: (...keys: string[]) => string | undefined;
  readonly page: ScopedSettings;
  readonly onEditInstructions: (setting: WritingInstructions) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { disabledFor, lockNote, page, onEditInstructions } = props;
  const { availability, projectSelected } = page;
  const mixed = gt({ context: "values differ across targets" })`Mixed`;
  const none = gt({ context: "no instructions are set" })`None`;
  const style = uniformWritingStyle(availability(["sourceControlWritingStyle"]).targets);
  const styleLocked = disabledFor("sourceControlWritingStyle");
  const guides = uniformMobileSetting(
    availability(["reviewGuidesEnabled"]).targets,
    "reviewGuidesEnabled",
  );
  const guideInstructions = uniformMobileSetting(
    availability(["reviewGuideInstructions"]).targets,
    "reviewGuideInstructions",
  );
  const footer = (text: string, ...keys: string[]) =>
    [text, lockNote(...keys)].filter(Boolean).join(" ");
  return (
    <>
      <SettingsSection
        title={gt`Commits & pull requests`}
        footer={footer(
          style.mode === null ? "" : m(SOURCE_CONTROL_WRITING_STYLES[style.mode].description),
          "sourceControlWritingStyle",
          "sourceControlWriterModelSelection",
        )}
      >
        <SettingsSelectRow
          icon="textformat"
          label={gt({ context: "how commit messages are written" })`Style`}
          value={style.mode === null ? mixed : m(SOURCE_CONTROL_WRITING_STYLES[style.mode].label)}
          actions={
            styleLocked
              ? []
              : SourceControlWritingStyleMode.literals.map((mode) => ({
                  id: mode,
                  title: m(SOURCE_CONTROL_WRITING_STYLES[mode].label),
                  state: style.mode === mode ? ("on" as const) : undefined,
                }))
          }
          onSelect={(id) => {
            const mode = SourceControlWritingStyleMode.literals.find((entry) => entry === id);
            if (mode) void page.write({ sourceControlWritingStyle: { mode } });
          }}
        />
        {style.mode === "custom" || style.mode === null ? (
          <SettingsRow
            icon="text.alignleft"
            label={gt`Instructions`}
            value={
              style.customInstructions === null
                ? mixed
                : firstLine(style.customInstructions) || none
            }
            valuePosition="trailing"
            disabled={styleLocked}
            onPress={() => onEditInstructions("sourceControlWritingStyle")}
          />
        ) : null}
        <SettingSwitch
          page={page}
          setting="sourceControlWritingStyle"
          isOn={(settings) => settings.sourceControlWritingStyle.followChangeRequestTemplates}
          patch={(followChangeRequestTemplates) => ({
            sourceControlWritingStyle: { followChangeRequestTemplates },
          })}
          icon="doc.text"
          label={gt`PR templates`}
        />
        <ModelRow
          setting="sourceControlWriterModelSelection"
          label={gt`Writing model`}
          fallback={gt`Text generation model`}
          page={page}
          disabled={disabledFor("sourceControlWriterModelSelection")}
        />
      </SettingsSection>
      {projectSelected && guides === false ? null : (
        <SettingsSection
          title={gt`Review guides`}
          footer={footer(
            gt`An agent explains each pull request and points out what needs review.`,
            "reviewGuidesEnabled",
            "reviewGuideModelSelection",
            "reviewGuideInstructions",
          )}
        >
          {projectSelected ? null : (
            <SettingSwitch
              page={page}
              setting="reviewGuidesEnabled"
              icon="list.bullet.indent"
              label={gt`Guide tab`}
            />
          )}
          {guides === false ? null : (
            <>
              <ModelRow
                setting="reviewGuideModelSelection"
                label={gt({ context: "the AI model setting" })`Model`}
                fallback={gt`Writing model`}
                page={page}
                disabled={disabledFor("reviewGuideModelSelection")}
              />
              <SettingsRow
                icon="text.alignleft"
                label={gt`Instructions`}
                value={guideInstructions === null ? mixed : firstLine(guideInstructions) || none}
                valuePosition="trailing"
                disabled={disabledFor("reviewGuideInstructions")}
                onPress={() => onEditInstructions("reviewGuideInstructions")}
              />
            </>
          )}
        </SettingsSection>
      )}
    </>
  );
}

function ModelRow(props: {
  readonly setting: SourceControlModelSetting;
  readonly label: string;
  readonly fallback: string;
  readonly page: ScopedSettings;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { setting, page } = props;
  const { targets } = page.availability([setting]);
  const target = targets[0];
  const config = useEnvironmentServerConfig(target?.environment.environmentId ?? null);
  const mixed = scopedSettingsAreMixed(targets, [setting]);
  const selection = target?.settings[setting] ?? null;
  const shownName =
    selection && !mixed
      ? savedModelName([{ providers: config?.providers ?? null }], selection)
      : undefined;
  // The other environments are read only while the first one cannot name the model.
  const otherName = useAtomValue(
    serverEnvironment.savedModelNameAtom(
      JSON.stringify(
        selection === null || mixed || shownName !== undefined
          ? null
          : {
              environmentIds: targets.slice(1).map(({ environment }) => environment.environmentId),
              instanceId: selection.instanceId,
              model: selection.model,
            },
      ),
    ),
  );
  const name = selection && (shownName ?? otherName ?? selection.model);
  return (
    <SettingsSelectRow
      icon="brain"
      label={props.label}
      value={
        mixed ? gt({ context: "values differ across targets" })`Mixed` : (name ?? props.fallback)
      }
      actions={
        props.disabled
          ? []
          : [
              {
                id: "fallback",
                title: props.fallback,
                state: !mixed && selection === null ? "on" : undefined,
              },
              {
                id: "choose",
                title: gt`Choose a model…`,
                state: !mixed && selection !== null ? "on" : undefined,
              },
            ]
      }
      onSelect={(id) => {
        if (id === "fallback") void page.write({ [setting]: null });
        else navigation.navigate("SettingsModelPicker", { setting });
      }}
    />
  );
}
