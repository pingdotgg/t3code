import { useGT } from "gt-react";
import { useRef } from "react";

import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ChildAgentModelGuidanceSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const edited = useRef(false);
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["childAgentModelGuidance"]);
  const defaultGuidance = DEFAULT_UNIFIED_SETTINGS.childAgentModelGuidance;

  return (
    <SettingsRow
      serverScoped
      settingKeys={["childAgentModelGuidance"]}
      {...searchableSetting("child-agent-model-guidance")}
      description={gt(
        "How agents pick a provider and model for threads they start. Leave empty to let them choose freely.",
      )}
      resetAction={
        mixed || settings.childAgentModelGuidance !== defaultGuidance ? (
          <SettingResetButton
            ariaLabel={gt("Reset agent model guidance to default")}
            onClick={() => updateSettings({ childAgentModelGuidance: defaultGuidance })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          key={`${scopeKey}:${mixed}:${settings.childAgentModelGuidance}`}
          aria-label={gt("Agent model guidance")}
          onChange={() => {
            edited.current = true;
          }}
          rows={4}
          defaultValue={mixed ? "" : settings.childAgentModelGuidance}
          placeholder={
            mixed
              ? gt("Mixed. Enter guidance to apply to all selected targets.")
              : gt("Claude for large builds. Codex for investigations.")
          }
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== settings.childAgentModelGuidance))
              updateSettings({ childAgentModelGuidance: value });
            edited.current = false;
          }}
        />
      </div>
    </SettingsRow>
  );
}
