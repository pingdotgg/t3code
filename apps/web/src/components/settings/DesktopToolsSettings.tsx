import { useState } from "react";
import { T, useGT } from "gt-react";
import { DEFAULT_QUICK_CHAT_SHORTCUT, quickChatShortcut } from "@t3tools/shared/quickChat";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { useClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { useDesktopTools } from "../../desktopTools";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsSection, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function DesktopToolsSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { quick, awake, island, failed } = useDesktopTools();
  const mediaControls = useClientSettings((settings) => settings.notchMediaControls);
  const [recording, setRecording] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const mac = isMacPlatform(navigator.platform);
  const bridge = window.desktopBridge;
  const fail = () => useDesktopTools.setState({ failed: true });
  const save = (shortcut: string | null) => {
    setRecording(false);
    setInvalid(false);
    void bridge?.quickChat
      ?.setShortcut(shortcut)
      .then((value) => useDesktopTools.setState({ quick: value, failed: false }), fail);
  };
  if (!quick && !island && awake === undefined && !failed) return null;
  return (
    <SettingsSection id="desktop-tools" title={gt`Desktop`}>
      {quick ? (
        <SettingsRow
          {...setting("quick-chat")}
          description={
            invalid
              ? gt`Use Command or Ctrl with Shift or Alt and a letter, number, function key, or Space. Some system shortcuts are reserved.`
              : quick.shortcut && !quick.registered
                ? gt`The shortcut is unavailable. Choose another combination.`
                : gt`Open a floating composer from any app. Press the shortcut again to close it.`
          }
          control={
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                aria-pressed={recording}
                onClick={() => setRecording(!recording)}
                onBlur={() => setRecording(false)}
                onKeyDown={(event) => {
                  if (!recording || event.key === "Tab") return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === "Escape") {
                    setRecording(false);
                    setInvalid(false);
                    return;
                  }
                  if (["Shift", "Meta", "Control", "Alt"].includes(event.key)) return;
                  const shortcut = quickChatShortcut(event, mac);
                  if (shortcut) save(shortcut);
                  else setInvalid(true);
                }}
              >
                {recording
                  ? gt`Press shortcut…`
                  : (quick.shortcut?.replace("CommandOrControl", mac ? "⌘" : "Ctrl") ??
                    gt`Set shortcut`)}
              </Button>
              {quick.shortcut ? (
                <Button size="sm" variant="ghost" onClick={() => save(null)}>
                  <T>Disable</T>
                </Button>
              ) : null}
              {quick.shortcut !== DEFAULT_QUICK_CHAT_SHORTCUT ? (
                <Button size="sm" variant="ghost" onClick={() => save(DEFAULT_QUICK_CHAT_SHORTCUT)}>
                  <T>Reset</T>
                </Button>
              ) : null}
            </div>
          }
        />
      ) : null}
      {island?.supported || (mac && bridge?.notchIsland) ? (
        <SettingsRow
          {...setting("notch-island")}
          description={
            island?.supported
              ? gt`Click a thread to read and reply in the notch. Open it in AK Code or pop it out for more space.`
              : gt`Requires macOS 13 or newer with the Notch Island helper bundled in this desktop build.`
          }
          control={
            <Switch
              aria-label={gt`Notch island`}
              checked={Boolean(island?.supported && island.enabled)}
              disabled={!island?.supported}
              onCheckedChange={(enabled) =>
                void bridge?.notchIsland
                  ?.setEnabled(enabled)
                  .then((value) => useDesktopTools.setState({ island: value, failed: false }), fail)
              }
            />
          }
        />
      ) : null}
      {island?.supported ? (
        <SettingsRow
          {...setting("notch-media-controls")}
          description={gt`Control Now Playing and system volume in the expanded notch. macOS may ask for Accessibility access to send media keys.`}
          control={
            <Switch
              aria-label={gt`Notch media controls`}
              checked={mediaControls}
              disabled={!island.enabled}
              onCheckedChange={(enabled) =>
                void updateClientSettings({ notchMediaControls: enabled }).catch(fail)
              }
            />
          }
        />
      ) : null}
      {awake !== undefined ? (
        <SettingsRow
          {...setting("keep-awake-on-ac")}
          description={gt`Keep AK Code awake while agents work or remote sessions are connected. Releases on battery power.`}
          control={
            <Switch
              aria-label={gt`Keep awake on AC power`}
              checked={awake}
              onCheckedChange={(enabled) =>
                void bridge?.keepAwake
                  ?.setEnabled(enabled)
                  .then((value) => useDesktopTools.setState({ awake: value, failed: false }), fail)
              }
            />
          }
        />
      ) : null}
      {failed ? (
        <p role="alert" className="p-3 text-sm text-destructive">
          <T>Could not update desktop settings.</T>
        </p>
      ) : null}
    </SettingsSection>
  );
}
