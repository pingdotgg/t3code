import { useGT } from "gt-react";

import { InstructionsRow } from "./InstructionsRow";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useScopedSettingsMixed } from "./useScopedSettings";

export function ThreadTitleInstructionsSettings() {
  const gt = useGT();
  const { targets } = useSettingsScope();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed(["threadTitleInstructions"]);
  return (
    <InstructionsRow
      key={targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",")}
      {...useSearchableSetting()("thread-title-instructions")}
      settingKeys={["threadTitleInstructions"]}
      description={gt`Added to the prompt that names threads.`}
      value={settings.threadTitleInstructions}
      mixed={mixed}
      placeholder={gt`Keep titles to a few words. Lead with the main subject.`}
      resetLabel={gt`Reset thread title instructions to default`}
      toPatch={(threadTitleInstructions) => ({ threadTitleInstructions })}
    />
  );
}
