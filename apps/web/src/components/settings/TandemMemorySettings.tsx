import { TANDEM_MEMORY_DEFAULT } from "@t3tools/contracts/desktopControl";
import { useGT } from "gt-react";
import { useRef } from "react";

import { Textarea } from "../ui/textarea";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Shown inside Tandem's settings while desktop control is on. */
export function TandemMemorySettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const edited = useRef(false);
  // The note describes one Mac, so it is edited one machine at a time.
  const oneMachine = connectedEnvironments.length === 1;
  return (
    <>
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-answer-on-screen")}
        settingKeys={["tandemAnswerOnScreen"]}
        description={gt`When you ask the pill about something on your screen, the answer is written on a glass card right beside it, and the pill shows a short title. Short answers to general questions stay under the pill.`}
        control={
          <ScopedSwitch
            settingKeys={["tandemAnswerOnScreen"]}
            checked={settings.tandemAnswerOnScreen}
            onCheckedChange={(checked) =>
              updateSettings({ tandemAnswerOnScreen: Boolean(checked) })
            }
            aria-label={gt`Answers on screen`}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-memory")}
        settingKeys={["tandemMemoryEnabled"]}
        description={gt`Agents using Tandem read a short note about this Mac when they start, and add to it as they learn, such as which browser you use or a faster shortcut.`}
        control={
          <ScopedSwitch
            settingKeys={["tandemMemoryEnabled"]}
            checked={settings.tandemMemoryEnabled}
            onCheckedChange={(checked) => updateSettings({ tandemMemoryEnabled: Boolean(checked) })}
            aria-label={gt`Tandem memory`}
          />
        }
      />
      {settings.tandemMemoryEnabled && !oneMachine ? (
        <SettingsRow
          serverScoped
          title={gt`What Tandem remembers`}
          description={gt`Each machine keeps its own note. Choose one machine above to read or edit it.`}
        />
      ) : null}
      {settings.tandemMemoryEnabled && oneMachine ? (
        <SettingsRow
          serverScoped
          title={gt`What Tandem remembers`}
          settingKeys={["tandemMemory"]}
          description={gt`One entry per line, as "- key: fact". Agents replace an entry by its key. Keep passwords and personal details out.`}
          resetAction={
            settings.tandemMemory === TANDEM_MEMORY_DEFAULT ? null : (
              <SettingResetButton
                ariaLabel={gt`Reset Tandem memory to default`}
                onClick={() => updateSettings({ tandemMemory: TANDEM_MEMORY_DEFAULT })}
              />
            )
          }
        >
          <div className="mt-3 max-w-2xl pb-3.5">
            <Textarea
              key={settings.tandemMemory}
              dir="auto"
              aria-label={gt`What Tandem remembers`}
              rows={10}
              spellCheck={false}
              defaultValue={settings.tandemMemory}
              onChange={() => {
                edited.current = true;
              }}
              onBlur={(event) => {
                const value = event.target.value;
                if (edited.current && value !== settings.tandemMemory)
                  updateSettings({ tandemMemory: value });
                edited.current = false;
              }}
            />
          </div>
        </SettingsRow>
      ) : null}
    </>
  );
}
