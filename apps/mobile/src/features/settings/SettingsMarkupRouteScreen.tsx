import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Path } from "react-native-svg";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import {
  MARKUP_FADE_HOLD_MS,
  MARKUP_FADE_HOLD_PRESETS,
  MARKUP_INK_COLOR_PRESETS,
  MARKUP_STROKE_WEIGHTS,
  MARKUP_STROKE_WEIGHT_WIDTHS,
  resolveMarkupBadgeForeground,
  resolveMarkupInkColor,
  resolveMarkupPreferences,
} from "../../lib/markupPreferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildPressureRibbonPath } from "../files/scrawl/scrawlInk";
import { playTactileInkPreviewTap, stopTactileInkHaptics } from "../files/scrawl/tactileInkNative";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const INK_LABELS = {
  crimson: msg({ context: "ink color" })`Crimson`,
  amber: msg({ context: "ink color" })`Amber`,
  cyan: msg({ context: "ink color" })`Cyan`,
  lime: msg({ context: "ink color" })`Lime`,
  magenta: msg({ context: "ink color" })`Magenta`,
  theme: msg({ context: "ink color from the current theme" })`Theme`,
};

const WEIGHT_LABELS = {
  fine: msg({ context: "stroke weight" })`Fine`,
  medium: msg({ context: "stroke weight" })`Medium`,
  bold: msg({ context: "stroke weight" })`Bold`,
};

const HOLD_LABELS = {
  quick: msg({ context: "delay before ink fades" })`Quick`,
  normal: msg({ context: "delay before ink fades" })`Normal`,
  long: msg({ context: "delay before ink fades" })`Long`,
};

const PREVIEW_SAMPLES = Array.from({ length: 61 }, (_, i) => {
  const progress = i / 60;
  const phase = progress * Math.PI;
  return {
    x: 8 + 224 * progress,
    y: 29 - 16 * Math.sin(phase * 2.5) - 5 * progress,
    force: 0.08 + 0.86 * Math.sin(phase) ** 2,
    t: i * 8,
  };
});

const WEIGHT_SAMPLES = [
  { x: 8, y: 12, t: 0 },
  { x: 32, y: 12, t: 20 },
  { x: 56, y: 12, t: 40 },
];

export function SettingsMarkupRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { colors } = useControlTheme();
  const primary = colors["--color-primary"];
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const disabled = !AsyncResult.isSuccess(preferences) || preferences.waiting;
  const markupPrefs = resolveMarkupPreferences(
    AsyncResult.isSuccess(preferences) ? preferences.value : undefined,
    primary,
  );
  const { inkColor, strokeWidths } = markupPrefs;
  const secondsFormat = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: 2 });
  const triggerPreviewHaptic = () => {
    if (markupPrefs.hapticsEnabled) playTactileInkPreviewTap();
  };

  return (
    <SettingsScreen title={gt({ context: "drawing annotations, settings page title" })`Markup`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="flex-row items-center justify-center gap-2 rounded-2xl bg-grouped-card px-4 py-4"
        >
          <View
            className="size-[28px] items-center justify-center rounded-full"
            style={{ backgroundColor: inkColor }}
          >
            <AppText
              allowFontScaling={false}
              className="font-t3-bold"
              style={{ color: resolveMarkupBadgeForeground(inkColor) }}
            >
              {1}
            </AppText>
          </View>
          <View className="min-w-0 flex-1 max-w-[240px]">
            <Svg width="100%" height={52} viewBox="0 0 240 52">
              <Path d={buildPressureRibbonPath(PREVIEW_SAMPLES, 1, strokeWidths)} fill={inkColor} />
            </Svg>
          </View>
        </View>
        <SettingsSection title={gt`Ink color`}>
          <View accessibilityRole="radiogroup" className="flex-row flex-wrap p-2">
            {MARKUP_INK_COLOR_PRESETS.map((preset) => {
              const checked = markupPrefs.inkColorPreset === preset;
              const color = resolveMarkupInkColor(preset, primary);
              const label = m(INK_LABELS[preset]);
              return (
                <Pressable
                  key={preset}
                  accessibilityRole="radio"
                  accessibilityLabel={label}
                  accessibilityState={{ checked, disabled }}
                  disabled={disabled}
                  onPress={() => {
                    triggerPreviewHaptic();
                    void savePreferences({ markupInkColor: preset });
                  }}
                  className="w-1/3 items-center gap-1 px-1 py-2 active:opacity-70"
                >
                  <View
                    className={cn(
                      "size-[44px] items-center justify-center rounded-full border-2",
                      checked ? "border-primary" : "border-transparent",
                    )}
                  >
                    <View
                      className="size-[36px] items-center justify-center rounded-full"
                      style={{ backgroundColor: color }}
                    >
                      {checked ? (
                        <SymbolView
                          name="checkmark"
                          size={18}
                          weight="bold"
                          tintColor={resolveMarkupBadgeForeground(color)}
                        />
                      ) : null}
                    </View>
                  </View>
                  <AppText
                    textRole="footnote"
                    className={cn(
                      "text-center",
                      checked ? "font-t3-bold text-foreground" : "text-foreground-muted",
                    )}
                  >
                    {label}
                  </AppText>
                </Pressable>
              );
            })}
          </View>
        </SettingsSection>
        <View className="gap-2">
          <AppText textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
            {gt`Stroke weight`}
          </AppText>
          <View accessibilityRole="radiogroup" className="flex-row gap-2">
            {MARKUP_STROKE_WEIGHTS.map((weight) => {
              const checked = markupPrefs.strokeWeight === weight;
              const label = m(WEIGHT_LABELS[weight]);
              return (
                <Pressable
                  key={weight}
                  accessibilityRole="radio"
                  accessibilityLabel={label}
                  accessibilityState={{ checked, disabled }}
                  disabled={disabled}
                  onPress={() => {
                    triggerPreviewHaptic();
                    void savePreferences({ markupStrokeWeight: weight });
                  }}
                  className={cn(
                    "min-w-0 flex-1 items-center gap-1.5 rounded-2xl border-2 bg-grouped-card px-2 py-3 active:opacity-70",
                    checked ? "border-primary" : "border-transparent",
                  )}
                >
                  <Svg width="100%" height={24} viewBox="0 0 64 24">
                    <Path
                      d={buildPressureRibbonPath(
                        WEIGHT_SAMPLES,
                        1,
                        MARKUP_STROKE_WEIGHT_WIDTHS[weight],
                      )}
                      fill={inkColor}
                    />
                  </Svg>
                  <AppText
                    textRole="footnote"
                    className={cn(
                      "text-center",
                      checked ? "font-t3-bold text-foreground" : "text-foreground-muted",
                    )}
                  >
                    {label}
                  </AppText>
                </Pressable>
              );
            })}
          </View>
        </View>
        <SettingsSection title={gt`Ink fade hold`}>
          {MARKUP_FADE_HOLD_PRESETS.map((hold, index) => {
            const seconds = secondsFormat.format(MARKUP_FADE_HOLD_MS[hold] / 1_000);
            return (
              <ListChoiceRow
                key={hold}
                label={m(HOLD_LABELS[hold])}
                detail={gt`${{ seconds }} s`}
                selected={markupPrefs.fadeHold === hold}
                separated={index > 0}
                disabled={disabled}
                onPress={() => void savePreferences({ markupFadeHold: hold })}
              />
            );
          })}
        </SettingsSection>
        {Platform.OS === "ios" ? (
          <SettingsSection title={gt({ context: "tactile feedback" })`Feedback`}>
            <SettingsSwitchRow
              label={gt`Drawing haptics`}
              subtitle={gt`Paper-grain texture while drawing on iOS.`}
              value={markupPrefs.hapticsEnabled}
              disabled={disabled}
              onValueChange={(markupHapticsEnabled) => {
                if (markupHapticsEnabled) playTactileInkPreviewTap();
                else stopTactileInkHaptics();
                void savePreferences({ markupHapticsEnabled });
              }}
            />
          </SettingsSection>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
