import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  modelSettingName,
  SOURCE_CONTROL_WRITING_STYLES,
  type SourceControlModelSetting,
  uniformWritingStyle,
} from "@t3tools/client-runtime/source-control-writing";
import {
  type ServerSettingsPatch,
  SourceControlWritingStyleMode,
} from "@t3tools/contracts/settings";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";

import { useEnvironmentServerConfig } from "../../../state/entities";
import { type ScopedMobileSettingsTarget, uniformMobileSetting } from "../settings-scoped-server";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SettingsSelectRow } from "./SettingsSelectRow";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

export type WritingInstructions = "sourceControlWritingStyle" | "reviewGuideInstructions";

const firstLine = (text: string) => text.trim().split("\n", 1)[0] ?? "";

/** How commits and pull requests are written, then the review guides an agent adds to them. */
export function SourceControlWritingSections(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly projectSelected: boolean;
  readonly disabledFor: (key: string) => boolean;
  readonly managed: (...keys: string[]) => string | undefined;
  readonly onChange: (patch: ServerSettingsPatch) => void;
  readonly onEditInstructions: (setting: WritingInstructions) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabledFor, managed, onChange, onEditInstructions } = props;
  const mixed = gt({ context: "values differ across targets" })`Mixed`;
  const none = gt({ context: "no instructions are set" })`None`;
  const style = uniformWritingStyle(targets);
  const styleLocked = disabledFor("sourceControlWritingStyle");
  const guides = uniformMobileSetting(targets, "reviewGuidesEnabled");
  const guideInstructions = uniformMobileSetting(targets, "reviewGuideInstructions");
  const footer = (text: string, ...keys: string[]) =>
    [text, managed(...keys)].filter(Boolean).join(" ");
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
            if (mode) onChange({ sourceControlWritingStyle: { mode } });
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
        <SettingsSwitchRow
          icon="doc.text"
          label={gt`Pull request templates`}
          value={targets.length === 0 ? false : style.followChangeRequestTemplates}
          disabled={styleLocked}
          onValueChange={(followChangeRequestTemplates) =>
            onChange({ sourceControlWritingStyle: { followChangeRequestTemplates } })
          }
        />
        <ModelRow
          setting="sourceControlWriterModelSelection"
          label={gt`Writing model`}
          fallback={gt`Text generation model`}
          targets={targets}
          disabled={disabledFor("sourceControlWriterModelSelection")}
          onChange={onChange}
        />
      </SettingsSection>
      {props.projectSelected && guides === false ? null : (
        <SettingsSection
          title={gt`Review guides`}
          footer={footer(
            gt`An agent explains each pull request and points out what needs review.`,
            "reviewGuidesEnabled",
            "reviewGuideModelSelection",
            "reviewGuideInstructions",
          )}
        >
          {props.projectSelected ? null : (
            <SettingsSwitchRow
              icon="list.bullet.indent"
              label={gt`Guide tab`}
              value={guides}
              disabled={disabledFor("reviewGuidesEnabled")}
              onValueChange={(reviewGuidesEnabled) => onChange({ reviewGuidesEnabled })}
            />
          )}
          {guides === false ? null : (
            <>
              <ModelRow
                setting="reviewGuideModelSelection"
                label={gt({ context: "the AI model setting" })`Model`}
                fallback={gt`Writing model`}
                targets={targets}
                disabled={disabledFor("reviewGuideModelSelection")}
                onChange={onChange}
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
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { setting, targets } = props;
  const target = targets[0];
  const config = useEnvironmentServerConfig(target?.environment.environmentId ?? null);
  const mixed = scopedSettingsAreMixed(targets, [setting]);
  const selection = target?.settings[setting] ?? null;
  const name = target && selection ? modelSettingName(config?.providers, selection) : null;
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
        if (id === "fallback") props.onChange({ [setting]: null });
        else navigation.navigate("SettingsModelPicker", { setting });
      }}
    />
  );
}
