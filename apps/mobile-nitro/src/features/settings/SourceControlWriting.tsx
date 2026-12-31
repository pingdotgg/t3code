import { useAtomValue } from "@effect/atom-react";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  isPickedModelSuperseded,
  type PickedModel,
  pickModel,
  scopedTargetId,
  withPickedModel,
} from "@t3tools/client-runtime/settings-models";
import { SettingSwitch } from "./SettingSwitch.tsx";
import {
  CUSTOM_WRITING_PLACEHOLDER,
  modelKeptNote,
  modelSettingName,
  providerFitsModelSetting,
  REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER,
  SOURCE_CONTROL_WRITING_STYLES,
  type SourceControlModelSetting,
  targetsWithoutModel,
  uniformWritingStyle,
} from "@t3tools/client-runtime/source-control-writing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ServerSettings, SourceControlWritingStyleMode } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useLayoutEffect, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes, WritingInstructions } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import {
  ChoiceMenuRow,
  FieldRow,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  ValueRow,
} from "./controls.tsx";
import { saveSettingsWrites } from "./settingsWrites.ts";
import { planMobileScopedSettingsPatch, uniformMobileSetting } from "./scopedServerSettings.ts";
import { type ScopedSettings, useScopedSettingsTargets } from "./useScopedSettingsTargets.ts";
import { useGuardedDraft } from "./useGuardedDraft.ts";

// An alert opened over the model sheet would leave with it.
const SHEET_CLOSE_MS = 600;

const readProviders = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId));

const firstLine = (text: string) => text.trim().split("\n", 1)[0] ?? "";

/** How commits and pull requests are written, then the review guides an agent adds to them. */
export function SourceControlWritingSections(props: {
  readonly disabledFor: (key: keyof ServerSettings) => boolean;
  readonly lockNote: (...keys: ReadonlyArray<string>) => string | undefined;
  readonly page: ScopedSettings;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { disabledFor, lockNote, page } = props;
  const { availability, projectSelected } = page;
  const mixed = m(msg({ context: "values differ across targets" })`Mixed`);
  const none = m(msg({ context: "no instructions are set" })`None`);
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
  const footer = (text: string | null, reason: string | undefined) => {
    const joined = [text, reason].filter(Boolean).join(" ");
    return joined === "" ? {} : { footer: joined };
  };
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection
        title={m(msg("Commits & pull requests"))}
        {...footer(
          style.mode === null ? null : m(SOURCE_CONTROL_WRITING_STYLES[style.mode].description),
          lockNote("sourceControlWritingStyle", "sourceControlWriterModelSelection"),
        )}
      >
        <ChoiceMenuRow
          icon="textformat"
          label={m(msg({ context: "how commit messages are written" })`Style`)}
          options={SourceControlWritingStyleMode.literals.map((mode) => ({
            id: mode,
            title: SOURCE_CONTROL_WRITING_STYLES[mode].label,
            description: SOURCE_CONTROL_WRITING_STYLES[mode].description,
          }))}
          selected={style.mode}
          unselected={mixed}
          disabled={styleLocked}
          onSelect={(mode) => void page.write({ sourceControlWritingStyle: { mode } })}
        />
        {style.mode === "custom" || style.mode === null ? (
          <ValueRow
            icon="text.alignleft"
            label={m(msg("Instructions"))}
            value={
              style.customInstructions === null
                ? mixed
                : firstLine(style.customInstructions) || none
            }
            chevron="right"
            disabled={styleLocked}
            onPress={() =>
              navigation.push("WritingInstructions", { setting: "sourceControlWritingStyle" })
            }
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
          title={m(msg("PR templates"))}
        />
        <ModelRow
          setting="sourceControlWriterModelSelection"
          label={m(msg("Writing model"))}
          fallback={m(msg("Text generation model"))}
          page={page}
          disabled={disabledFor("sourceControlWriterModelSelection")}
        />
      </GroupedSection>
      {projectSelected && guides === false ? null : (
        <GroupedSection
          title={m(msg("Review guides"))}
          {...footer(
            m(msg("An agent explains each pull request and points out what needs review.")),
            lockNote("reviewGuidesEnabled", "reviewGuideModelSelection", "reviewGuideInstructions"),
          )}
        >
          {projectSelected ? null : (
            <SettingSwitch
              page={page}
              setting="reviewGuidesEnabled"
              icon="list.bullet.indent"
              title={m(msg("Guide tab"))}
            />
          )}
          {guides === false ? null : (
            <ModelRow
              setting="reviewGuideModelSelection"
              label={m(msg({ context: "the AI model setting" })`Model`)}
              fallback={m(msg("Writing model"))}
              page={page}
              disabled={disabledFor("reviewGuideModelSelection")}
            />
          )}
          {guides === false ? null : (
            <ValueRow
              icon="text.alignleft"
              label={m(msg("Instructions"))}
              value={guideInstructions === null ? mixed : firstLine(guideInstructions) || none}
              chevron="right"
              disabled={disabledFor("reviewGuideInstructions")}
              onPress={() =>
                navigation.push("WritingInstructions", { setting: "reviewGuideInstructions" })
              }
            />
          )}
        </GroupedSection>
      )}
    </View>
  );
}

function ModelRow(props: {
  readonly setting: SourceControlModelSetting;
  readonly label: string;
  readonly fallback: string;
  readonly page: ScopedSettings;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const { setting, page } = props;
  const { targets } = page.availability([setting]);
  // The picker keeps the callback it was opened with while it changes the model's options.
  const latest = useRef(page);
  useLayoutEffect(() => {
    latest.current = page;
  });
  // Shown ahead of the server, on the row and in a reopened picker.
  const [picked, setPicked] = useState<PickedModel | null>(null);
  if (isPickedModelSuperseded(picked, targets, setting, scopedTargetId)) setPicked(null);
  const shown = withPickedModel(targets, setting, scopedTargetId, picked);
  const target = shown[0];
  const config = useAtomValue(
    serverEnvironment.configValueAtom(target?.environment.environmentId ?? null),
  );
  const mixed = scopedSettingsAreMixed(shown, [setting]);
  const selection = target?.settings[setting] ?? null;
  const name = target && selection ? modelSettingName(config?.providers, selection) : null;
  const pick = (next: ModelSelection) => {
    const current = latest.current;
    const { targets: open } = current.availability([setting]);
    const lacking = targetsWithoutModel(open, readProviders, setting, next);
    const note = modelKeptNote(open, lacking, mNow);
    const able = open.filter((candidate) => !lacking.includes(candidate));
    if (able.length > 0) {
      const made = pickModel(open, setting, scopedTargetId, next, (candidate) =>
        lacking.includes(candidate),
      );
      setPicked(made);
      void current.write({ [setting]: next }, able).then((landed) =>
        // A later pick is still to be saved, and stays shown.
        setPicked((now) => (now !== made ? now : landed ? { ...made, landed: true } : null)),
      );
    }
    if (note !== null) setTimeout(() => void showAlert(note, ""), SHEET_CLOSE_MS);
  };
  return (
    <ValueRow
      icon="brain"
      label={props.label}
      value={
        mixed
          ? m(msg({ context: "values differ across targets" })`Mixed`)
          : (name ?? props.fallback)
      }
      chevron="menu"
      disabled={props.disabled || target === undefined}
      menu={
        <MenuOverlay
          accessibilityTitle={props.label}
          items={[
            {
              id: "fallback",
              title: props.fallback,
              group: "",
              on: !mixed && selection === null,
            },
            {
              id: "choose",
              title: m(msg("Choose a model…")),
              group: "",
              on: !mixed && selection !== null,
            },
          ]}
          onSelect={(id) => {
            if (id === "fallback") {
              setPicked(null);
              void page.write({ [setting]: null });
            } else if (target) {
              openModelPickerForDraft({
                environmentId: target.environment.environmentId,
                projectId: target.projectId,
                selection: mixed ? null : selection,
                offersProvider: (provider) => providerFitsModelSetting(setting, provider),
                onSelectModel: pick,
              });
            }
          }}
        />
      }
    />
  );
}

/** apps/mobile's InstructionsSheet: one long text setting, for everything the filter selects. */
export function WritingInstructionsScreen() {
  const { setting } = useRoute().params as SettingsRoutes["WritingInstructions"];
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const m = useMessages();
  const guide = setting === "reviewGuideInstructions";
  const { projectSelected, availability } = useScopedSettingsTargets();
  const { targets } = availability([setting]);
  const [saved] = useState(() => savedInstructions(targets, setting));
  const { draft, setDraft, leave } = useGuardedDraft<string | null>({
    key: `instructions:${setting}`,
    initial: null,
    // Against what is saved now: after a save that reached only some environments, they differ.
    changed: (text) => text !== null && text !== savedInstructions(targets, setting),
    reopen: () => navigation.push("WritingInstructions", { setting }),
  });
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const save = async () => {
    if (draft === null || saving) return;
    dismissKeyboard();
    if (targets.length === 0) {
      setProblem(m(msg("The environment is not connected. Reconnect it and try again.")));
      return;
    }
    const text = draft.trim();
    setSaving(true);
    setProblem(undefined);
    const failure = await saveSettingsWrites(targets, (current) =>
      planMobileScopedSettingsPatch(
        current,
        projectSelected,
        guide
          ? { reviewGuideInstructions: text }
          : { sourceControlWritingStyle: { mode: "custom", customInstructions: text } },
      ),
    );
    setSaving(false);
    if (failure === null) leave();
    else setProblem(failure.message);
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: guide ? m(msg("Guide instructions")) : m(msg("Writing instructions")) }}
        confirm={{
          label: m(msg("Save")),
          disabled: draft === null || draft === savedInstructions(targets, setting),
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: () => void save(),
        }}
      />
      <SettingsPage lazy>
        <GroupedSection problem={problem}>
          <FieldRow
            placeholder={m(
              saved === null
                ? msg("Mixed. Enter instructions to apply to all selected targets.")
                : guide
                  ? REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER
                  : CUSTOM_WRITING_PLACEHOLDER,
            )}
            defaultValue={draft ?? saved ?? ""}
            multiline
            autoFocus
            disabled={saving}
            onChange={setDraft}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}

const savedInstructions = (targets: ScopedSettings["targets"], setting: WritingInstructions) =>
  setting === "reviewGuideInstructions"
    ? uniformMobileSetting(targets, "reviewGuideInstructions")
    : uniformWritingStyle(targets).customInstructions;
