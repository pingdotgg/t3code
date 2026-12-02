import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { useTheme } from "../../hooks/useTheme";
import type { ThemePreferenceMode } from "../../themePalette";
import { KinSettingsPage, KinSettingsRow, KinSettingsSection } from "./KinSettingsLayout";

// The phone's Appearance names and orders the three the same way.
const APPEARANCE_MODES: ReadonlyArray<{
  readonly mode: ThemePreferenceMode;
  readonly label: string;
}> = [
  { mode: "system", label: "System" },
  { mode: "light", label: "Light" },
  { mode: "dark", label: "Dark" },
];

/** Light, dark or the device's own, for this browser; the app's theme library is under This computer. */
export function KinAppearancePage() {
  const { appearanceMode, setAppearanceMode } = useTheme();
  return (
    <KinSettingsPage purpose="How Avalon Flow looks on this browser. Your other devices keep their own.">
      <KinSettingsSection>
        <KinSettingsRow
          title="Theme"
          control={
            <ToggleGroup
              aria-label="Theme"
              value={[appearanceMode]}
              onValueChange={(values) => {
                const picked = APPEARANCE_MODES.find((one) => one.mode === values[0]);
                if (picked !== undefined) setAppearanceMode(picked.mode);
              }}
            >
              {APPEARANCE_MODES.map(({ mode, label }) => (
                <Toggle key={mode} value={mode}>
                  {label}
                </Toggle>
              ))}
            </ToggleGroup>
          }
        />
      </KinSettingsSection>
    </KinSettingsPage>
  );
}
