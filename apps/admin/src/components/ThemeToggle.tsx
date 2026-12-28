import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";

import { setTheme, type Theme, useTheme } from "../lib/theme";
import { SEGMENTED_ITEM, SEGMENTED_LIST } from "./ui/segmented";

export const THEMES = [
  { value: "light", name: "Light", icon: SunIcon },
  { value: "dark", name: "Dark", icon: MoonIcon },
  { value: "system", name: "System", icon: MonitorIcon },
] as const;

export function ThemeToggle() {
  const theme = useTheme();
  return (
    <ToggleGroup<Theme>
      aria-label="Theme"
      className={SEGMENTED_LIST}
      value={[theme]}
      onValueChange={([next]) => {
        // Empty when the pressed one is pressed again.
        if (next) setTheme(next);
      }}
    >
      {THEMES.map(({ value, name, icon: Icon }) => (
        <Toggle
          key={value}
          value={value}
          aria-label={`${name} theme`}
          title={`${name} theme`}
          className={`${SEGMENTED_ITEM} w-7 data-pressed:bg-background data-pressed:text-foreground data-pressed:shadow-xs/10 dark:data-pressed:bg-input/72`}
        >
          <Icon aria-hidden className="size-3.5" />
        </Toggle>
      ))}
    </ToggleGroup>
  );
}
