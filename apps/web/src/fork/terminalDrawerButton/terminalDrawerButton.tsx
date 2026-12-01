import * as Schema from "effect/Schema";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Switch } from "~/components/ui/switch";
import { useLocalStorage } from "~/hooks/useLocalStorage";

import { TERMINAL_DRAWER_BUTTON_COPY as COPY } from "../forkCopy";
import { useBoardHostRole, useIsBoardHost } from "../whiteboard/role";

/** This browser's choice to show the top-right terminal drawer button on a board host. */
export const TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY = "t3code:fork:terminal-drawer-button-shown";
export const TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT = false;

const useTerminalDrawerButtonShown = () =>
  useLocalStorage(
    TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY,
    TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT,
    Schema.Boolean,
  );

/**
 * Returns whether the top-right terminal drawer button should render. Always true off a board host;
 * on a board host or while the role is "unknown", follows this browser's saved switch.
 */
export function useShowTerminalDrawerButton(): boolean {
  const role = useBoardHostRole();
  const [turnedOn] = useTerminalDrawerButtonShown();
  return role === "off" || turnedOn;
}

/** Settings > General > Top bar switch for the terminal drawer button. Renders only on a board host. */
export function TerminalDrawerButtonSetting() {
  const setting = useSearchableSetting();
  const boardHost = useIsBoardHost();
  const [turnedOn, setTurnedOn] = useTerminalDrawerButtonShown();
  if (!boardHost) return null;
  return (
    <SettingsSection id="top-bar" title={COPY.section}>
      <SettingsRow
        {...setting("top-bar-terminal-drawer-button")}
        description={COPY.description}
        resetAction={
          turnedOn !== TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT ? (
            <SettingResetButton
              ariaLabel={COPY.reset}
              onClick={() => setTurnedOn(TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT)}
            />
          ) : null
        }
        control={
          <Switch
            checked={turnedOn}
            onCheckedChange={(checked) => setTurnedOn(Boolean(checked))}
            aria-label={COPY.switchLabel}
          />
        }
      />
    </SettingsSection>
  );
}
