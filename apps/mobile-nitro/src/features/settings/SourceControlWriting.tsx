import { useAtomValue } from "@effect/atom-react";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { mixedSettingSwitch } from "@t3tools/client-runtime/scoped-switch";
import {
  CUSTOM_WRITING_PLACEHOLDER,
  environmentWithoutModel,
  modelSettingName,
  providerFitsModelSetting,
  REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER,
  SOURCE_CONTROL_WRITING_STYLES,
  type SourceControlModelSetting,
  uniformWritingStyle,
} from "@t3tools/client-runtime/source-control-writing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type ServerSettings,
  type ServerSettingsPatch,
  SourceControlWritingStyleMode,
} from "@t3tools/contracts/settings";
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
import { FieldRow, SETTINGS_SECTION_GAP, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import {
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
  uniformMobileSetting,
} from "./scopedServerSettings.ts";
import { saveSettingsWrites } from "./settingsWrites.ts";
import { useGuardedDraft } from "./useGuardedDraft.ts";

// An alert opened over the model sheet would leave with it.
const SHEET_CLOSE_MS = 600;

const readProviders = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId));

const firstLine = (text: string) => text.trim().split("\n", 1)[0] ?? "";

/** How commits and pull requests are written, then the review guides an agent adds to them. */
export function SourceControlWritingSections(props: {
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly projectSelected: boolean;
  readonly disabledFor: (key: keyof ServerSettings) => boolean;
  readonly managed: (...keys: ReadonlyArray<keyof ServerSettings>) => string | undefined;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { targets, disabledFor, managed, onChange } = props;
  const mixed = m(msg({ context: "values differ across targets" })`Mixed`);
  const none = m(msg({ context: "no instructions are set" })`None`);
  const style = uniformWritingStyle(targets);
  const styleLocked = disabledFor("sourceControlWritingStyle");
  const guides = uniformMobileSetting(targets, "reviewGuidesEnabled");
  const guideInstructions = uniformMobileSetting(targets, "reviewGuideInstructions");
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
          managed("sourceControlWritingStyle", "sourceControlWriterModelSelection"),
        )}
      >
        <ValueRow
          label={m(msg({ context: "how commit messages are written" })`Style`)}
          value={style.mode === null ? mixed : m(SOURCE_CONTROL_WRITING_STYLES[style.mode].label)}
          chevron="down"
          disabled={styleLocked}
          menu={
            <MenuOverlay
              items={SourceControlWritingStyleMode.literals.map((mode) => ({
                id: mode,
                title: m(SOURCE_CONTROL_WRITING_STYLES[mode].label),
                group: "",
                on: style.mode === mode,
              }))}
              onSelect={(id) => {
                const mode = SourceControlWritingStyleMode.literals.find((entry) => entry === id);
                if (mode) onChange({ sourceControlWritingStyle: { mode } });
              }}
            />
          }
        />
        {style.mode === "custom" || style.mode === null ? (
          <ValueRow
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
        <ToggleRow
          title={m(msg("PR templates"))}
          value={style.followChangeRequestTemplates}
          mixed={mixedSettingSwitch(
            targets,
            (settings) => settings.sourceControlWritingStyle.followChangeRequestTemplates,
            m,
          )}
          disabled={styleLocked}
          onChange={(followChangeRequestTemplates) =>
            onChange({ sourceControlWritingStyle: { followChangeRequestTemplates } })
          }
        />
        <ModelRow
          setting="sourceControlWriterModelSelection"
          label={m(msg("Writing model"))}
          fallback={m(msg("Text generation model"))}
          targets={targets}
          disabled={disabledFor("sourceControlWriterModelSelection")}
          onChange={onChange}
        />
      </GroupedSection>
      {props.projectSelected && guides === false ? null : (
        <GroupedSection
          title={m(msg("Review guides"))}
          {...footer(
            m(msg("An agent explains each pull request and points out what needs review.")),
            managed("reviewGuidesEnabled", "reviewGuideModelSelection", "reviewGuideInstructions"),
          )}
        >
          {props.projectSelected ? null : (
            <ToggleRow
              title={m(msg("Guide tab"))}
              value={guides}
              mixed={mixedSettingSwitch(targets, (settings) => settings.reviewGuidesEnabled, m)}
              disabled={disabledFor("reviewGuidesEnabled")}
              onChange={(reviewGuidesEnabled) => onChange({ reviewGuidesEnabled })}
            />
          )}
          {guides === false ? null : (
            <ModelRow
              setting="reviewGuideModelSelection"
              label={m(msg({ context: "the AI model setting" })`Model`)}
              fallback={m(msg("Writing model"))}
              targets={targets}
              disabled={disabledFor("reviewGuideModelSelection")}
              onChange={onChange}
            />
          )}
          {guides === false ? null : (
            <ValueRow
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
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
  readonly disabled: boolean;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  const { setting, targets } = props;
  // The picker keeps the callback it was opened with while it changes the model's options.
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const target = targets[0];
  const config = useAtomValue(
    serverEnvironment.configValueAtom(target?.environment.environmentId ?? null),
  );
  const mixed = scopedSettingsAreMixed(targets, [setting]);
  const selection = target?.settings[setting] ?? null;
  const name = target && selection ? modelSettingName(config?.providers, selection) : null;
  const pick = (next: ModelSelection) => {
    const environment = environmentWithoutModel(
      latest.current.targets,
      readProviders,
      setting,
      next,
    );
    if (environment === null) {
      latest.current.onChange({ [setting]: next });
      return;
    }
    setTimeout(
      () =>
        void showAlert(
          mNow(msg("Model not saved")),
          mNow(
            msg`This model is unavailable on ${{ environment }}. Select that environment to choose its model separately.`,
          ),
        ),
      SHEET_CLOSE_MS,
    );
  };
  return (
    <ValueRow
      label={props.label}
      value={
        mixed
          ? m(msg({ context: "values differ across targets" })`Mixed`)
          : (name ?? props.fallback)
      }
      chevron="down"
      disabled={props.disabled || target === undefined}
      menu={
        <MenuOverlay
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
              props.onChange({ [setting]: null });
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
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsScopeFilter();
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    selectedProjectKey === null
      ? null
      : (projectGroups
          .find((group) => group.key === selectedProjectKey)
          ?.members.map((member) => member.project) ?? []),
  );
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
      planServerSettingsWrites(
        current,
        selectedProjectKey !== null,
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

const savedInstructions = (
  targets: ReadonlyArray<ScopedMobileSettingsTarget>,
  setting: WritingInstructions,
) =>
  setting === "reviewGuideInstructions"
    ? uniformMobileSetting(targets, "reviewGuideInstructions")
    : uniformWritingStyle(targets).customInstructions;
