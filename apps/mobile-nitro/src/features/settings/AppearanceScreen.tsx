import { useAtomValue } from "@effect/atom-react";
import {
  type EffortDisplay,
  MAX_APPEARANCE_CONTRAST,
  MIN_APPEARANCE_CONTRAST,
  type ToolCallVisibility,
} from "@t3tools/contracts/settings";
import {
  customMobileThemeId,
  findCustomMobileTheme,
  getMobileThemePreviewColors,
  MOBILE_THEME_OPTIONS,
  THEME_CONTRAST_STEP,
  type MobileThemeAppearance,
  mobileThemeAppearances,
  resolveMobileThemeIds,
} from "@t3tools/shared/mobileTheme";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import { mixThemePreviewBase } from "@t3tools/shared/themePreview";
import { msg, type Msg } from "gt-i18n";
import { Fragment, type ReactNode, useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import {
  BASE_FONT_SIZE_STEP,
  CODE_FONT_SIZE_STEP,
  MAX_BASE_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_BASE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
  type MobileFontId,
  type MobileMonoFontId,
  type MobilePromptFontId,
  type ThemeId,
  type ThemePreference,
} from "../../state/preferences.logic.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import {
  isSystemColorsAvailable,
  readSystemColorPalettes,
  type MaterialYouPalettes,
} from "../../ui/materialYou.ts";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { themeFor, useTheme } from "../../ui/theme.ts";
import { ChoiceRow, Note, ToggleRow, useSettingsJump } from "./controls.tsx";
import { AddThemeCard, CustomThemeMenu } from "./CustomThemes.tsx";
import { ThemePreviewPane } from "./ThemePreviewPane.tsx";

const MODES: ReadonlyArray<{ readonly id: ThemePreference; readonly label: string | Msg }> = [
  { id: "auto", label: msg({ context: "appearance follows the system" })`System` },
  { id: "light", label: msg({ context: "light appearance" })`Light` },
  { id: "dark", label: msg({ context: "dark appearance" })`Dark` },
];

const THEME_NAMES: Readonly<Record<string, string | Msg>> = {
  grove: msg({ context: "color theme name" })`Grove`,
  ocean: msg({ context: "color theme name" })`Ocean`,
  ember: msg({ context: "color theme name" })`Ember`,
  iris: msg({ context: "color theme name" })`Iris`,
};

const TOOL_CALL_VISIBILITY_OPTIONS: ReadonlyArray<{
  readonly value: ToolCallVisibility;
  readonly label: string | Msg;
}> = [
  { value: "showAll", label: msg("Show all") },
  { value: "hideSuccessful", label: msg("Hide successful") },
  { value: "hideAll", label: msg("Hide all") },
  { value: "zen", label: msg({ context: "tool call visibility: only final answers" })`Zen` },
];

interface FontChoice<Id extends string> {
  readonly id: Id;
  readonly label: string | Msg;
  readonly detail?: string | Msg;
}

const FONT_CHOICES: ReadonlyArray<FontChoice<MobileFontId>> = [
  {
    id: "system",
    label: msg({ context: "font choice: the device's own system font" })`System`,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- typeface names are not translated
    detail: Platform.OS === "ios" ? "SF Pro" : "Roboto",
  },
  { id: "dm-sans", label: msg({ context: "font choice: the DM Sans typeface name" })`DM Sans` },
];

/** "app" follows the app font. */
const PROMPT_FONT_CHOICES: ReadonlyArray<FontChoice<MobilePromptFontId | "app">> = [
  { id: "app", label: msg({ context: "font choice: the same font as the app" })`App font` },
  ...FONT_CHOICES,
  {
    id: "meslo",
    label: msg({ context: "font choice: the MesloLGS NF typeface name" })`MesloLGS NF`,
  },
];

const MONO_FONT_CHOICES: ReadonlyArray<FontChoice<MobileMonoFontId>> = [
  {
    id: "system",
    label: msg({ context: "font choice: the device's own system font" })`System`,
    detail: Platform.OS === "ios" ? "SF Mono" : undefined,
  },
  {
    id: "meslo",
    label: msg({ context: "font choice: the MesloLGS NF typeface name" })`MesloLGS NF`,
    detail: msg({
      context: "font choice detail: the font has terminal prompt icons",
    })`Includes Nerd Font symbols`,
  },
];

/** "code" follows the monospace font. */
const TERMINAL_FONT_CHOICES: ReadonlyArray<FontChoice<MobileMonoFontId | "code">> = [
  { id: "code", label: msg({ context: "font choice: the same font as code" })`Monospace font` },
  ...MONO_FONT_CHOICES,
];

const EFFORT_DISPLAY_CHOICES: ReadonlyArray<FontChoice<EffortDisplay>> = [
  { id: "label", label: msg({ context: "show effort as a word" })`Word` },
  { id: "bars", label: msg({ context: "show effort as bars" })`Bars` },
];

const fontSizeFormats = new Map<string, Intl.NumberFormat>();

/** Terminal font sizes have one decimal; Hermes takes milliseconds to build a formatter. */
function fontSizeFormat(locale: string) {
  let format = fontSizeFormats.get(locale);
  if (format === undefined) {
    format = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    fontSizeFormats.set(locale, format);
  }
  return format;
}

function themeName(
  option: { readonly id: string; readonly label: string },
  resolve: MessageResolver,
) {
  const name = THEME_NAMES[option.id];
  return name === undefined ? option.label : resolve(name);
}

function SectionLabel(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={14} fontWeight="medium" color={theme.secondary} layout={{ paddingLeft: 8 }}>
      {props.children}
    </Text>
  );
}

function ModeCard(props: {
  readonly mode: ThemePreference;
  readonly label: string;
  readonly selected: boolean;
  readonly themeIds: { readonly light: ThemeId; readonly dark: ThemeId };
}) {
  const theme = useTheme();
  const customThemes = useAtomValue(preferencesAtom, (preferences) => preferences.customThemes);
  const panes: ReadonlyArray<MobileThemeAppearance> =
    props.mode === "auto" ? ["light", "dark"] : [props.mode];
  return (
    <Pressable
      onPress={() => void savePreferences({ theme: props.mode })}
      layout={{ flex: 1, gap: 8, padding: 8, borderWidth: props.selected ? 2 : 1 }}
      style={{
        background: props.selected ? theme.subtle : theme.groupedCard,
        borderColor: props.selected ? theme.primary : theme.border,
        cornerRadius: 24,
      }}
    >
      <View
        layout={{ width: 56, height: 96, alignSelf: "center", padding: 3, borderWidth: 1.5 }}
        style={{ borderColor: theme.border, cornerRadius: 16, background: theme.drawer }}
      >
        <View
          layout={{ flex: 1, flexDirection: "row", overflow: "hidden" }}
          style={{ cornerRadius: 11 }}
        >
          {panes.map((appearance) => (
            <ThemePreviewPane
              key={appearance}
              tokens={themeFor(props.themeIds[appearance], appearance, customThemes)}
            />
          ))}
        </View>
      </View>
      <Text
        fontSize={16}
        fontWeight={props.selected ? "bold" : "regular"}
        color={props.selected ? theme.foreground : theme.muted}
        textAlign="center"
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

const orbGradients = new Map<string, readonly [string, string, string]>();

/** The orb's gradient stops: its accent and action colors over its mixed base. */
function orbGradient(
  themeId: ThemeId,
  appearance: MobileThemeAppearance,
  systemPalettes: MaterialYouPalettes | null,
  customThemes: ReadonlyArray<ThemeDefinition>,
) {
  const custom = findCustomMobileTheme(themeId, customThemes);
  if (custom !== undefined) {
    const colors = getMobileThemePreviewColors(themeId, appearance, customThemes);
    return [colors.accent, mixThemePreviewBase(colors, appearance), colors.messageAction] as const;
  }
  const system =
    themeId === "material-you" && systemPalettes !== null ? systemPalettes[appearance] : null;
  const key =
    system === null
      ? `${themeId}:${appearance}`
      : `${themeId}:${appearance}:${system.surface}:${system.tertiary}:${system.primary}`;
  let stops = orbGradients.get(key);
  if (stops === undefined) {
    const colors =
      system === null
        ? getMobileThemePreviewColors(themeId, appearance)
        : { canvas: system.surface, accent: system.primary, messageAction: system.tertiary };
    stops = [colors.accent, mixThemePreviewBase(colors, appearance), colors.messageAction];
    orbGradients.set(key, stops);
  }
  return stops;
}

/** The theme's preview orb: its accent and action colors over its mixed base. */
function Orb(props: {
  readonly themeId: ThemeId;
  readonly appearance: MobileThemeAppearance;
  readonly systemPalettes: MaterialYouPalettes | null;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const customThemes = useAtomValue(preferencesAtom, (preferences) => preferences.customThemes);
  const stops = orbGradient(props.themeId, props.appearance, props.systemPalettes, customThemes);
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ width: 66, height: 66, alignItems: "center", justifyContent: "center" }}
    >
      {/* The ring is its own view: rounding the Pressable would clip the badge at its corner. */}
      {props.selected ? (
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, width: 66, height: 66, borderWidth: 3 }}
          style={{ borderColor: theme.primary, cornerRadius: 33 }}
        />
      ) : null}
      <View
        layout={{ width: 56, height: 56, borderWidth: 1 }}
        style={{
          cornerRadius: 28,
          borderColor:
            props.appearance === "dark" ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.1)",
          background: {
            type: "linear-gradient",
            colors: [...stops],
            locations: [0, 0.55, 1],
            start: { x: 0.15, y: 0.1 },
            end: { x: 0.9, y: 1 },
          },
        }}
      />
      {props.selected ? (
        <View
          layout={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: 20,
            height: 20,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: 1,
          }}
          style={{ background: theme.card, borderColor: theme.border, cornerRadius: 10 }}
        >
          <Icon
            name={props.appearance === "light" ? "sun.max" : "moon"}
            size={12}
            color={theme.icon}
          />
        </View>
      ) : null}
    </Pressable>
  );
}

function ThemeCard(props: {
  readonly id: ThemeId;
  readonly label: string;
  readonly systemPalettes: MaterialYouPalettes | null;
  readonly lightSelected: boolean;
  readonly darkSelected: boolean;
  /** The palettes the theme has. */
  readonly appearances?: ReadonlyArray<MobileThemeAppearance>;
  /** Edits and removes a theme the user added. */
  readonly menu?: ReactNode;
}) {
  const theme = useTheme();
  const light = props.appearances?.includes("light") !== false;
  const dark = props.appearances?.includes("dark") !== false;
  return (
    <Pressable
      onPress={() =>
        void savePreferences({
          ...(light ? { lightThemeId: props.id } : {}),
          ...(dark ? { darkThemeId: props.id } : {}),
        })
      }
      layout={{
        flex: 1,
        gap: 12,
        paddingTop: 16,
        paddingBottom: 16,
        paddingLeft: 8,
        paddingRight: 8,
        borderWidth: 1,
      }}
      style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 24 }}
    >
      <View layout={{ flexDirection: "row", justifyContent: "center", gap: 8 }}>
        {light ? (
          <Orb
            themeId={props.id}
            appearance="light"
            systemPalettes={props.systemPalettes}
            selected={props.lightSelected}
            onPress={() => void savePreferences({ lightThemeId: props.id })}
          />
        ) : null}
        {dark ? (
          <Orb
            themeId={props.id}
            appearance="dark"
            systemPalettes={props.systemPalettes}
            selected={props.darkSelected}
            onPress={() => void savePreferences({ darkThemeId: props.id })}
          />
        ) : null}
      </View>
      <View layout={{ height: 24, justifyContent: "center" }}>
        <Text
          fontSize={18}
          fontWeight="medium"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={props.menu === undefined ? {} : { marginLeft: 32, marginRight: 32 }}
        >
          {props.label}
        </Text>
        {props.menu === undefined ? null : (
          <View layout={{ position: "absolute", right: -4, top: -10 }}>{props.menu}</View>
        )}
      </View>
    </Pressable>
  );
}

/** Discrete stepper + visual fill bar matching RN's FontSizeSliderRow at 120fps. */
function SliderRow(props: {
  readonly icon: string;
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly valueLabel: string;
  readonly onChange: (value: number) => void;
}) {
  const theme = useTheme();
  const canDecrease = props.value > props.min;
  const canIncrease = props.value < props.max;
  const fraction =
    props.max > props.min
      ? Math.max(0, Math.min(1, (props.value - props.min) / (props.max - props.min)))
      : 0;
  const stepBy = (direction: -1 | 1) => {
    const raw = props.value + direction * props.step;
    const snapped = Math.round(raw / props.step) * props.step;
    const clamped = Math.max(props.min, Math.min(props.max, Number(snapped.toFixed(2))));
    if (clamped !== props.value) props.onChange(clamped);
  };
  return (
    <View
      layout={{ gap: 10, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <Icon name={props.icon} size={22} color={theme.iconMuted} />
        <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
          {props.label}
        </Text>
        <Text fontSize={15} color={theme.muted}>
          {props.valueLabel}
        </Text>
      </View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Pressable
          onPress={() => {
            if (canDecrease) stepBy(-1);
          }}
          layout={{
            width: 34,
            height: 34,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{
            background: theme.subtle,
            cornerRadius: 17,
            opacity: canDecrease ? 1 : 0.4,
          }}
        >
          <Icon name="minus" size={14} color={theme.foreground} />
        </Pressable>
        <View
          layout={{ flex: 1, height: 6, flexDirection: "row", overflow: "hidden" }}
          style={{ background: theme.subtleStrong, cornerRadius: 3 }}
        >
          {fraction > 0 ? (
            <View
              layout={{ flex: fraction }}
              style={{ background: theme.primary, cornerRadius: 3 }}
            />
          ) : null}
          {fraction < 1 ? <View layout={{ flex: 1 - fraction }} /> : null}
        </View>
        <Pressable
          onPress={() => {
            if (canIncrease) stepBy(1);
          }}
          layout={{
            width: 34,
            height: 34,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{
            background: theme.subtle,
            cornerRadius: 17,
            opacity: canIncrease ? 1 : 0.4,
          }}
        >
          <Icon name="plus" size={14} color={theme.foreground} />
        </Pressable>
      </View>
    </View>
  );
}

function MenuRow<Id extends string>(props: {
  readonly icon: string;
  readonly label: string;
  readonly choices: ReadonlyArray<FontChoice<Id>>;
  readonly selected: Id;
  readonly onSelect: (id: Id) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const selected = props.choices.find((choice) => choice.id === props.selected);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
      }}
    >
      <Icon name={props.icon} size={22} color={theme.iconMuted} />
      <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
        {props.label}
      </Text>
      <Text fontSize={15} color={theme.muted}>
        {selected === undefined ? "" : m(selected.label)}
      </Text>
      <Icon name="chevron.up.chevron.down" size={12} color={theme.chevron} />
      <MenuOverlay
        accessibilityTitle={props.label}
        items={props.choices.map((choice) => ({
          id: choice.id,
          title:
            choice.detail === undefined
              ? m(choice.label)
              : `${m(choice.label)} · ${typeof choice.detail === "string" ? choice.detail : m(choice.detail)}`,
          group: "",
          on: choice.id === props.selected,
        }))}
        onSelect={(id) => {
          const choice = props.choices.find((entry) => entry.id === id);
          if (choice) props.onSelect(choice.id);
        }}
      />
    </View>
  );
}

function TextPreview(props: { readonly fontSize: number }) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const m = useMessages();
  return (
    <View layout={{ gap: 6, paddingLeft: 18, paddingRight: 18, paddingTop: 16, paddingBottom: 8 }}>
      <Text
        fontSize={Math.max(12, Math.round(props.fontSize * 1.12))}
        fontWeight="bold"
        {...(typography.uiFonts.bold === undefined ? {} : { font: typography.uiFonts.bold })}
        color={theme.foreground}
      >
        {m(msg("Text preview"))}
      </Text>
      <Text
        fontSize={props.fontSize}
        lineHeight={Math.max(18, Math.round(props.fontSize * 1.44))}
        {...(typography.uiFonts.regular === undefined ? {} : { font: typography.uiFonts.regular })}
        color={theme.secondary}
        numberOfLines={0}
      >
        {m(msg("Chat messages, headings, and prose scale with this size and typeface."))}
      </Text>
    </View>
  );
}

function CodePreview(props: { readonly fontSize: number; readonly wordBreak: boolean }) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const sample = "const response = await client.threads.stream({ includeToolCalls: visibility });";
  return (
    <View layout={{ padding: 14, gap: 4 }} style={{ background: theme.codeBackground }}>
      <Text
        fontSize={props.fontSize}
        lineHeight={Math.max(14, Math.round(props.fontSize * 1.5))}
        {...(typography.monoFont === undefined ? {} : { font: typography.monoFont })}
        color={theme.foreground}
        numberOfLines={props.wordBreak ? 0 : 1}
        ellipsizeMode="tail"
      >
        {sample}
      </Text>
    </View>
  );
}

function TerminalPreview(props: { readonly fontSize: number }) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const prompt = "$ vp run typecheck  ✓ 0 errors in 1.2s";
  return (
    <View
      layout={{ padding: 14 }}
      style={{ background: theme.appearance === "dark" ? "#0d1117" : "#18181b" }}
    >
      <Text
        fontSize={props.fontSize}
        lineHeight={Math.max(12, Math.round(props.fontSize * 1.45))}
        {...(typography.terminalFont === undefined ? {} : { font: typography.terminalFont })}
        color="#e4e4e7"
        numberOfLines={1}
        iosRenderer="core-text"
        ellipsizeMode="tail"
      >
        {prompt}
      </Text>
    </View>
  );
}

export function AppearanceScreen() {
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const typography = useAppearanceTypography();
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const terminalFontSizeFormat = fontSizeFormat(locale);
  const systemColorsAvailable = isSystemColorsAvailable();
  const systemPalettes = systemColorsAvailable ? readSystemColorPalettes() : null;
  const availableThemes = MOBILE_THEME_OPTIONS.filter(
    (option) => option.id !== "material-you" || systemColorsAvailable,
  );
  const themeIds = resolveMobileThemeIds(preferences);
  const themeTiles = [
    ...availableThemes.map((option) => ({
      key: option.id as string,
      tile: (
        <ThemeCard
          id={option.id}
          label={themeName(option, m)}
          systemPalettes={systemPalettes}
          lightSelected={themeIds.light === option.id}
          darkSelected={themeIds.dark === option.id}
        />
      ),
    })),
    ...preferences.customThemes.map((custom) => {
      const id = customMobileThemeId(custom);
      return {
        key: id as string,
        tile: (
          <ThemeCard
            id={id}
            label={custom.label}
            systemPalettes={null}
            lightSelected={themeIds.light === id}
            darkSelected={themeIds.dark === id}
            appearances={mobileThemeAppearances(custom)}
            menu={<CustomThemeMenu theme={custom} />}
          />
        ),
      };
    }),
    { key: "add", tile: <AddThemeCard /> },
  ];
  const themeRows = Array.from({ length: Math.ceil(themeTiles.length / 2) }, (_, row) =>
    themeTiles.slice(row * 2, row * 2 + 2),
  );
  const [belowFoldReady, setBelowFoldReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setBelowFoldReady(true));
    return () => cancelAnimationFrame(id);
  }, []);
  const { appearance } = typography;
  const holdAtTop = useSettingsJump();

  return (
    <ScrollPage
      holdAtTop={holdAtTop}
      gap={24}
      paddingTop={12}
      paddingBottom={32}
      paddingHorizontal={20}
      background={theme.screen}
    >
      <View key="mode" layout={{ gap: 8 }}>
        <SectionLabel>{m(msg("Color scheme"))}</SectionLabel>
        <View layout={{ flexDirection: "row", gap: 8 }}>
          {MODES.map((mode) => (
            <ModeCard
              key={mode.id}
              mode={mode.id}
              label={m(mode.label)}
              selected={preferences.theme === mode.id}
              themeIds={themeIds}
            />
          ))}
        </View>
      </View>

      <View key="themes" layout={{ gap: 12 }}>
        <SectionLabel>{m(msg("Themes"))}</SectionLabel>
        {themeRows.map((row) => (
          <View key={row[0]?.key} layout={{ flexDirection: "row", gap: 12 }}>
            {row.map(({ key, tile }) => (
              <Fragment key={key}>{tile}</Fragment>
            ))}
          </View>
        ))}
      </View>

      {belowFoldReady ? (
        <>
          <GroupedSection
            key="interface"
            title={m(msg("Interface"))}
            footer={m(msg("Branch controls stay above the message box after a thread starts."))}
          >
            <SliderRow
              icon="sun.max"
              label={m(msg("Contrast"))}
              min={MIN_APPEARANCE_CONTRAST}
              max={MAX_APPEARANCE_CONTRAST}
              step={THEME_CONTRAST_STEP}
              value={preferences.appearanceContrast}
              valueLabel={`${preferences.appearanceContrast}%`}
              onChange={(appearanceContrast) => void savePreferences({ appearanceContrast })}
            />
            <MenuRow
              icon="chart.bar"
              label={m(msg("Effort display"))}
              choices={EFFORT_DISPLAY_CHOICES}
              selected={preferences.effortDisplay}
              onSelect={(effortDisplay) => void savePreferences({ effortDisplay })}
            />
            <ToggleRow
              icon="arrow.triangle.branch"
              title={m(msg("Keep branch controls"))}
              value={preferences.persistComposerContext}
              onChange={(persistComposerContext) =>
                void savePreferences({ persistComposerContext })
              }
            />
            <ToggleRow
              icon="tag"
              title={m(msg("Version pill"))}
              value={preferences.stageBadgeEnabled}
              onChange={(stageBadgeEnabled) => void savePreferences({ stageBadgeEnabled })}
            />
          </GroupedSection>

          <View key="tool-calls" layout={{ gap: 8 }}>
            <GroupedSection title={m(msg("Tool calls in chat"))}>
              {TOOL_CALL_VISIBILITY_OPTIONS.map((option) => (
                <ChoiceRow
                  key={option.value}
                  title={m(option.label)}
                  selected={preferences.toolCallVisibility === option.value}
                  onPress={() => void savePreferences({ toolCallVisibility: option.value })}
                />
              ))}
            </GroupedSection>
            <Note>
              {m(
                msg(
                  "Hide the commands, edits, and searches agents run. Hide successful keeps failures. Zen shows only final answers. Approvals, questions, and errors always show.",
                ),
              )}
            </Note>
          </View>

          <GroupedSection
            key="text"
            title={m(msg({ context: "settings section for text size" })`Text`)}
          >
            <TextPreview fontSize={appearance.baseFontSize} />
            <SliderRow
              icon="textformat.size"
              label={m(msg("Text size"))}
              min={MIN_BASE_FONT_SIZE}
              max={MAX_BASE_FONT_SIZE}
              step={BASE_FONT_SIZE_STEP}
              value={appearance.baseFontSize}
              valueLabel={m(msg`${{ size: appearance.baseFontSize }} pt`)}
              onChange={(baseFontSize) => void savePreferences({ baseFontSize })}
            />
            <MenuRow
              icon="textformat"
              label={m(msg({ context: "settings row for the app typeface" })`Font`)}
              choices={FONT_CHOICES}
              selected={typography.fontId}
              onSelect={(fontId) => void savePreferences({ fontId })}
            />
            <MenuRow
              icon="pencil"
              label={m(
                msg({ context: "settings row for the typeface of the message box" })`Prompt font`,
              )}
              choices={PROMPT_FONT_CHOICES}
              selected={preferences.promptFontId ?? "app"}
              onSelect={(id) => void savePreferences({ promptFontId: id === "app" ? null : id })}
            />
            <MenuRow
              icon="chevron.left.forwardslash.chevron.right"
              label={m(
                msg({
                  context: "settings row for the typeface of code, diffs, and the terminal",
                })`Monospace font`,
              )}
              choices={MONO_FONT_CHOICES}
              selected={typography.monoFontId}
              onSelect={(monoFontId) => void savePreferences({ monoFontId })}
            />
          </GroupedSection>

          <GroupedSection key="code" title={m(msg("Code & Diffs"))}>
            <CodePreview fontSize={appearance.codeFontSize} wordBreak={appearance.codeWordBreak} />
            <ToggleRow
              title={m(msg("Custom font size"))}
              value={appearance.isCodeFontSizeCustom}
              onChange={(enabled) =>
                void savePreferences({ codeFontSize: enabled ? appearance.codeFontSize : null })
              }
            />
            {appearance.isCodeFontSizeCustom ? (
              <SliderRow
                icon="textformat.size"
                label={m(msg("Font size"))}
                min={MIN_CODE_FONT_SIZE}
                max={MAX_CODE_FONT_SIZE}
                step={CODE_FONT_SIZE_STEP}
                value={appearance.codeFontSize}
                valueLabel={m(msg`${{ size: appearance.codeFontSize }} pt`)}
                onChange={(codeFontSize) => void savePreferences({ codeFontSize })}
              />
            ) : null}
            <ToggleRow
              title={m(msg("Word break"))}
              value={appearance.codeWordBreak}
              onChange={(codeWordBreak) => void savePreferences({ codeWordBreak })}
            />
          </GroupedSection>

          <GroupedSection
            key="terminal"
            title={m(msg({ context: "settings section for the terminal" })`Terminal`)}
          >
            <TerminalPreview fontSize={appearance.terminalFontSize} />
            <MenuRow
              icon="chevron.left.forwardslash.chevron.right"
              label={m(msg({ context: "settings row for the typeface of the terminal" })`Font`)}
              choices={TERMINAL_FONT_CHOICES}
              selected={preferences.terminalFontId ?? "code"}
              onSelect={(id) => void savePreferences({ terminalFontId: id === "code" ? null : id })}
            />
            <ToggleRow
              title={m(msg("Custom font size"))}
              value={appearance.isTerminalFontSizeCustom}
              onChange={(enabled) =>
                void savePreferences({
                  terminalFontSize: enabled ? appearance.terminalFontSize : null,
                })
              }
            />
            {appearance.isTerminalFontSizeCustom ? (
              <SliderRow
                icon="textformat.size"
                label={m(msg("Font size"))}
                min={MIN_TERMINAL_FONT_SIZE}
                max={MAX_TERMINAL_FONT_SIZE}
                step={TERMINAL_FONT_SIZE_STEP}
                value={appearance.terminalFontSize}
                valueLabel={m(
                  msg`${{ size: terminalFontSizeFormat.format(appearance.terminalFontSize) }} pt`,
                )}
                onChange={(terminalFontSize) => void savePreferences({ terminalFontSize })}
              />
            ) : null}
          </GroupedSection>

          <GroupedSection key="usage-limits">
            <ToggleRow
              title={m(msg("Show usage consumed"))}
              description={m(
                msg(
                  "Fill usage limit bars from 0% to 100% used instead of draining the remaining allowance.",
                ),
              )}
              value={preferencesLoaded ? preferences.usageLimitsShowUsed : null}
              onChange={(usageLimitsShowUsed) => void savePreferences({ usageLimitsShowUsed })}
            />
          </GroupedSection>
        </>
      ) : null}
    </ScrollPage>
  );
}
