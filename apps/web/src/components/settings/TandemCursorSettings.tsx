import {
  TANDEM_CURSOR_DEFAULT_COLOR,
  TANDEM_CURSOR_PRESETS,
  TANDEM_CURSOR_STYLES,
} from "@t3tools/contracts/desktopControl";
import {
  tandemCursorColorLabel,
  tandemCursorStyleLabel,
} from "@t3tools/client-runtime/contract-labels";
import { tandemCursorPalette } from "@t3tools/client-runtime/tandem-cursor-palette";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { TandemCursorPreview } from "./TandemCursorPreview";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const choiceClass =
  "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset forced-colors:aria-pressed:outline-2 forced-colors:aria-pressed:outline-solid";

/** Shown inside Tandem's settings while desktop control is on. */
export function TandemCursorSettings() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const styleMixed = useScopedSettingsMixed(["tandemCursorStyle"]);
  const colorMixed = useScopedSettingsMixed(["tandemCursorColor"]);
  // The custom color previews while the picker is open, and is saved once when it closes.
  const [draft, setDraft] = useState<string | null>(null);
  const color = draft ?? settings.tandemCursorColor;
  const palette = tandemCursorPalette(color);
  const isPreset = TANDEM_CURSOR_PRESETS.some((preset) => preset.hex === color.toLowerCase());
  const commitColor = (next: string) => {
    setDraft(null);
    if (next.toLowerCase() !== settings.tandemCursorColor.toLowerCase())
      updateSettings({ tandemCursorColor: next.toLowerCase() });
  };

  return (
    <>
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-cursor-style")}
        settingKeys={["tandemCursorStyle"]}
        description={gt`How the agent's cursor looks while it uses this Mac. The named pointer carries a small Tandem tag, so you can always tell it from your own.`}
        resetAction={
          settings.tandemCursorStyle === "named" ? null : (
            <SettingResetButton
              ariaLabel={gt`Reset cursor style to default`}
              onClick={() => updateSettings({ tandemCursorStyle: "named" })}
            />
          )
        }
      >
        <div
          className="mt-3 grid max-w-2xl grid-cols-2 gap-2 pb-3.5 @min-[32rem]/settings-row:grid-cols-4"
          role="group"
          aria-label={gt`Cursor style`}
        >
          {TANDEM_CURSOR_STYLES.map((style) => {
            const selected = !styleMixed && settings.tandemCursorStyle === style;
            return (
              <button
                key={style}
                type="button"
                aria-pressed={selected}
                onClick={() => updateSettings({ tandemCursorStyle: style })}
                className={cn(
                  "flex flex-col items-center gap-2 rounded-lg border bg-background px-2 pt-3 pb-2 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground",
                  selected && "border-primary text-foreground inset-ring inset-ring-primary/40",
                  choiceClass,
                )}
              >
                <span className="flex h-11 items-center justify-center">
                  <TandemCursorPreview style={style} palette={palette} />
                </span>
                {tandemCursorStyleLabel(style, m)}
              </button>
            );
          })}
        </div>
      </SettingsRow>
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-cursor-color")}
        settingKeys={["tandemCursorColor"]}
        description={gt`Every shade of the cursor, its glow and its click ripple comes from this color.`}
        resetAction={
          settings.tandemCursorColor === TANDEM_CURSOR_DEFAULT_COLOR ? null : (
            <SettingResetButton
              ariaLabel={gt`Reset cursor color to default`}
              onClick={() => updateSettings({ tandemCursorColor: TANDEM_CURSOR_DEFAULT_COLOR })}
            />
          )
        }
        control={
          <div className="flex items-center gap-1" role="group" aria-label={gt`Cursor color`}>
            {TANDEM_CURSOR_PRESETS.map((preset) => {
              const selected = !colorMixed && color.toLowerCase() === preset.hex;
              return (
                <button
                  key={preset.hex}
                  type="button"
                  aria-label={tandemCursorColorLabel(preset.name, m)}
                  aria-pressed={selected}
                  onClick={() => commitColor(preset.hex)}
                  className={cn(
                    "flex size-7 items-center justify-center rounded-full",
                    choiceClass,
                  )}
                >
                  <span
                    className={cn(
                      "size-4.5 rounded-full",
                      selected && "ring-2 ring-foreground/80 ring-offset-2 ring-offset-background",
                    )}
                    style={{ backgroundColor: preset.hex }}
                  />
                </button>
              );
            })}
            <label
              className={cn(
                "relative ml-1 flex size-7 cursor-pointer items-center justify-center rounded-full focus-within:ring-2 focus-within:ring-ring focus-within:ring-inset",
              )}
            >
              <span
                className={cn(
                  "size-4.5 rounded-full border border-dashed border-foreground/40",
                  !colorMixed &&
                    !isPreset &&
                    "border-solid ring-2 ring-foreground/80 ring-offset-2 ring-offset-background",
                )}
                style={isPreset ? undefined : { backgroundColor: color }}
              />
              <input
                type="color"
                aria-label={gt`Custom cursor color`}
                className="absolute inset-0 size-full cursor-pointer opacity-0"
                value={color}
                onChange={(event) => setDraft(event.currentTarget.value)}
                onBlur={(event) => commitColor(event.currentTarget.value)}
                ref={(node) => {
                  if (node === null) return;
                  // The native picker reports "change" once, when it closes.
                  const commit = () => commitColor(node.value);
                  node.addEventListener("change", commit);
                  return () => node.removeEventListener("change", commit);
                }}
              />
            </label>
          </div>
        }
      />
    </>
  );
}
