import type { CSSProperties } from "react";
import { useGT } from "gt-react";
import { MAX_THREAD_DURATION, useThreadMotion } from "../../lib/forkThreadMotion";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ThreadMotionSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { value, setValue, duration } = useThreadMotion();
  const ratio = duration / MAX_THREAD_DURATION;
  const sliderStyle = {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
  return (
    <>
      <SettingsRow
        {...setting("fork-thread-motion")}
        description={gt`Animate threads, the sidebar, Settings, sent messages and agent completion. Off by default.`}
        resetAction={
          value.enabled || value.override !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset to default`}
              onClick={() => setValue({ enabled: false, override: null })}
            />
          ) : null
        }
        control={
          <Switch
            checked={value.enabled}
            onCheckedChange={(enabled) => setValue({ ...value, enabled })}
            aria-label={gt`Thread animations`}
          />
        }
      />
      <SettingsRow
        {...setting("fork-thread-duration")}
        description={
          value.override === null
            ? gt`Follows Appearance. Move the slider to override it for these animations. Zero disables motion.`
            : gt`Custom timing. Reset to follow Appearance.`
        }
        resetAction={
          value.override !== null ? (
            <SettingResetButton
              ariaLabel={gt`Use default`}
              onClick={() => setValue({ ...value, override: null })}
            />
          ) : null
        }
        control={
          <div className="flex w-full items-center gap-3 sm:w-64">
            <output
              htmlFor="fork-motion-slider"
              className="min-w-16 text-center font-mono text-xs tabular-nums"
            >
              {duration} ms
            </output>
            <input
              id="fork-motion-slider"
              aria-label={gt`Thread animation duration`}
              type="range"
              min={0}
              max={MAX_THREAD_DURATION}
              step={25}
              className="settings-slider min-w-0 flex-1"
              style={sliderStyle}
              value={duration}
              disabled={!value.enabled}
              onChange={(event) =>
                setValue({ ...value, override: event.currentTarget.valueAsNumber })
              }
            />
          </div>
        }
      />
    </>
  );
}
