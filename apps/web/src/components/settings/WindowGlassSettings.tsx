import type { CSSProperties } from "react";
import { useGT } from "gt-react";
import { EyeIcon } from "lucide-react";
import {
  DEFAULT_CLIENT_SETTINGS,
  MAX_GLASS_BLUR,
  MIN_GLASS_OPACITY,
  MAX_GLASS_OPACITY,
  type WindowMaterial,
  resolveWindowMaterial,
} from "@t3tools/contracts/settings";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { isMacPlatform, isWindowsPlatform } from "../../lib/utils";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

type SliderKey = keyof typeof controls;

const controls = {
  windowTint: { id: "window-tint", min: 0, max: 100 },
  sidebarTint: { id: "sidebar-tint", min: 0, max: 100 },
  sidePanelTint: { id: "side-panel-tint", min: 0, max: 100 },
  glassOpacity: { id: "glass-opacity", min: MIN_GLASS_OPACITY, max: MAX_GLASS_OPACITY },
  glassBlur: { id: "glass-blur", min: 0, max: MAX_GLASS_BLUR },
} as const;

function GlassSlider({ field, description }: { field: SliderKey; description?: string }) {
  const gt = useGT();
  const { id, min, max } = controls[field];
  const setting = useSearchableSetting()(`setting-${id}`);
  const material = useScopedSettings((settings) => settings.windowMaterial);
  const savedValue = useScopedSettings((settings) => settings[field]);
  const value = useScopedSettings((settings) => settings[field] ?? settings.windowTint);
  const update = useUpdateScopedSettings();
  const ratio = (value - min) / (max - min);
  const style = {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
  const display = field === "glassBlur" ? `${value} px` : `${value}%`;
  return (
    <SettingsRow
      {...setting}
      description={description}
      resetAction={
        savedValue !== DEFAULT_CLIENT_SETTINGS[field] ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ name: setting.title }} to default`}
            onClick={() => update({ [field]: DEFAULT_CLIENT_SETTINGS[field] })}
          />
        ) : null
      }
      control={
        <div className="flex w-full items-center gap-3 sm:w-52">
          <output
            htmlFor={id}
            className="min-w-14 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
          >
            {display}
          </output>
          <input
            id={id}
            aria-label={setting.title}
            aria-valuetext={display}
            className="settings-slider min-w-0 flex-1"
            type="range"
            disabled={material === "off" && field !== "glassOpacity"}
            min={min}
            max={max}
            step={1}
            value={value}
            style={style}
            onChange={(event) => {
              const next = event.currentTarget.valueAsNumber;
              if (!Number.isInteger(next) || next < min || next > max) return;
              update({ [field]: next });
            }}
          />
        </div>
      }
    />
  );
}

export function WindowGlassSettings() {
  const gt = useGT();
  const setting = useSearchableSetting()("setting-window-material");
  const material = useScopedSettings((settings) => settings.windowMaterial);
  const update = useUpdateScopedSettings();
  const reduced = useMediaQuery("(prefers-reduced-transparency: reduce)");
  const mac = isMacPlatform(navigator.platform);
  const windows = isWindowsPlatform(navigator.platform);
  const selected = resolveWindowMaterial(material, mac ? "darwin" : windows ? "win32" : "linux");
  const labels: Partial<Record<WindowMaterial, string>> = mac
    ? {
        off: gt`Off`,
        sidebar: gt`Frosted`,
        menu: gt`Menu glass`,
        hud: gt`Smoked`,
        clear: gt`Clear (no blur)`,
      }
    : windows
      ? { off: gt`Off`, mica: gt`Mica`, acrylic: gt`Acrylic`, tabbed: gt`Mica Alt` }
      : { off: gt`Off`, clear: gt({ context: "setting value" })`On` };
  return (
    <SettingsSection
      id="window-glass"
      title={gt`Window glass`}
      description={
        reduced && mac
          ? gt`Reduce Transparency is on in macOS. Turn it off to see the desktop through the window.`
          : reduced && windows
            ? gt`Turn on Transparency effects in Windows Settings to see window glass.`
            : windows
              ? gt`Mica and Mica Alt use your wallpaper. Acrylic blurs what’s behind the window.`
              : gt`Lower the tint to see more of the desktop. Set all tints to 100% for a solid window.`
      }
      headerAction={
        <Button
          disabled={material === "off"}
          type="button"
          size="xs"
          variant="outline"
          data-glass-preview=""
        >
          <EyeIcon />
          {gt`Hold to preview`}
        </Button>
      }
    >
      <SettingsRow
        {...setting}
        resetAction={
          material !== DEFAULT_CLIENT_SETTINGS.windowMaterial ? (
            <SettingResetButton
              ariaLabel={gt`Reset ${{ name: setting.title }} to default`}
              onClick={() => update({ windowMaterial: DEFAULT_CLIENT_SETTINGS.windowMaterial })}
            />
          ) : null
        }
        control={
          <div className="w-full sm:w-52">
            <Select
              value={selected}
              onValueChange={(value) => {
                if (
                  value === "off" ||
                  value === "sidebar" ||
                  value === "menu" ||
                  value === "hud" ||
                  value === "mica" ||
                  value === "acrylic" ||
                  value === "tabbed" ||
                  value === "clear"
                )
                  update({ windowMaterial: value });
              }}
            >
              <SelectTrigger size="sm" aria-label={setting.title}>
                <SelectValue>{labels[selected]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {Object.entries(labels).map(([key, label]) => (
                  <SelectItem key={key} value={key}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        }
      />
      <GlassSlider field="windowTint" />
      <GlassSlider field="sidebarTint" />
      <GlassSlider field="sidePanelTint" />
      <GlassSlider
        field="glassOpacity"
        description={gt`Higher values make menus, dialogs, and the composer more solid.`}
      />
      <GlassSlider
        field="glassBlur"
        description={gt`Blurs content behind menus, dialogs, and the composer.`}
      />
    </SettingsSection>
  );
}
