import { useAtomValue } from "@effect/atom-react";
import {
  SURFACE_STYLES,
  type SurfaceStyle,
  type ToolCallVisibility,
} from "@t3tools/contracts/settings";
import {
  MOBILE_SURFACE_STYLE_LABEL,
  MOBILE_SURFACE_STYLE_LABELS,
  resolveMobileSurfaceStyleTokens,
} from "@t3tools/shared/mobileSurfaceStyle";
import {
  getMobileThemePreviewColors,
  MOBILE_THEME_OPTIONS,
  type MobileThemeAppearance,
} from "@t3tools/shared/mobileTheme";
import { mixThemePreviewBase } from "@t3tools/shared/themePreview";
import { msg, type Msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import {
  BASE_FONT_SIZE_STEP,
  CODE_FONT_SIZE_STEP,
  MAX_BASE_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_BASE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  resolveAndroidNavigationStyle,
  TERMINAL_FONT_SIZE_STEP,
  type AndroidNavigationStyle,
  type MobileFontId,
  type MobileMonoFontId,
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
import { SurfaceFrame } from "../../ui/SurfaceFrame.tsx";
import { type Theme, themeFor, useTheme } from "../../ui/theme.ts";
import { ChoiceRow, Note, ToggleRow } from "./controls.tsx";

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

/** A bar `fraction` of its row wide, from the leading or trailing edge. */
function Bar(props: {
  readonly fraction: number;
  readonly height: number;
  readonly color: string;
  readonly trailing?: boolean;
}) {
  const bar = (
    <View
      layout={{ flex: props.fraction, height: props.height }}
      style={{ background: props.color, cornerRadius: props.height / 2 }}
    />
  );
  const rest = <View layout={{ flex: 1 - props.fraction }} />;
  return (
    <View layout={{ flexDirection: "row" }}>
      {props.trailing ? rest : bar}
      {props.trailing ? bar : rest}
    </View>
  );
}

/** A tiny screen drawn in a theme's own tokens: header, two lines, a user bubble. */
function PreviewPane(props: { readonly tokens: Theme }) {
  const t = props.tokens;
  return (
    <View layout={{ flex: 1 }} style={{ background: t.screen }}>
      <View
        layout={{ height: 18, flexDirection: "row", alignItems: "center", gap: 3, padding: 4 }}
        style={{ background: t.card }}
      >
        <View layout={{ width: 5, height: 5 }} style={{ background: t.primary, cornerRadius: 3 }} />
        <View layout={{ flex: 1, height: 3 }} style={{ background: t.tertiary, cornerRadius: 2 }} />
      </View>
      <View layout={{ flex: 1, justifyContent: "space-between", padding: 4 }}>
        <View layout={{ gap: 3 }}>
          <Bar fraction={0.72} height={5} color={t.subtle} />
          <Bar fraction={0.46} height={5} color={t.subtle} />
        </View>
        <View layout={{ gap: 3, paddingBottom: 6 }}>
          <Bar fraction={0.78} height={10} color={t.userBubble} trailing />
          <Bar fraction={0.38} height={3} color={t.tertiary} trailing />
        </View>
      </View>
    </View>
  );
}

function ModeCard(props: {
  readonly mode: ThemePreference;
  readonly label: string;
  readonly selected: boolean;
  readonly themeIds: { readonly light: ThemeId; readonly dark: ThemeId };
}) {
  const theme = useTheme();
  const panes: ReadonlyArray<MobileThemeAppearance> =
    props.mode === "auto" ? ["light", "dark"] : [props.mode];
  const inner = (
    <>
      <View
        layout={{ width: 56, height: 96, alignSelf: "center", padding: 3, borderWidth: 1.5 }}
        style={{ borderColor: theme.border, cornerRadius: 16, background: theme.sheet }}
      >
        <View
          layout={{ flex: 1, flexDirection: "row", overflow: "hidden" }}
          style={{ cornerRadius: 11 }}
        >
          {panes.map((appearance) => (
            <PreviewPane
              key={appearance}
              tokens={themeFor(props.themeIds[appearance], appearance)}
            />
          ))}
        </View>
      </View>
      <Text
        fontSize={16}
        fontWeight={props.selected ? "bold" : "regular"}
        color={props.selected ? theme.foreground : theme.secondary}
        textAlign="center"
      >
        {props.label}
      </Text>
    </>
  );
  if (props.selected) {
    return (
      <Pressable
        onPress={() => void savePreferences({ theme: props.mode })}
        layout={{ flex: 1, gap: 8, padding: 8, borderWidth: 2 }}
        style={{
          background: theme.surfaceTokens.selectionFill ?? theme.subtle,
          borderColor: theme.primary,
          cornerRadius: 24,
        }}
      >
        {inner}
      </Pressable>
    );
  }
  return (
    <SurfaceFrame
      tokens={theme.surfaceTokens.card}
      cornerRadius={24}
      layout={{ flex: 1 }}
      contentLayout={{ gap: 8, padding: 8 }}
    >
      <Pressable onPress={() => void savePreferences({ theme: props.mode })} layout={{ gap: 8 }}>
        {inner}
      </Pressable>
    </SurfaceFrame>
  );
}

function SurfaceStyleCard(props: {
  readonly styleId: SurfaceStyle;
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const theme = useTheme();
  const preview = resolveMobileSurfaceStyleTokens(
    props.styleId,
    theme.variables,
    theme.appearance === "dark",
  );
  const headerBackground =
    preview.table.headerOverlay === "transparent" ? undefined : preview.table.headerOverlay;
  const inner = (
    <>
      <View
        layout={{ gap: 6, padding: 8, borderWidth: 0.5 }}
        style={{ background: theme.screen, borderColor: theme.borderSubtle, cornerRadius: 12 }}
      >
        <View layout={{ flexDirection: "row", gap: 6 }}>
          <SurfaceFrame
            tokens={preview.lit}
            cornerRadius={9}
            layout={{ flex: 1 }}
            contentLayout={{
              height: 18,
              alignItems: "center",
              justifyContent: "center",
              paddingLeft: 6,
              paddingRight: 6,
            }}
          >
            <View
              layout={{ width: "58%", height: 3 }}
              style={{ background: preview.litForegroundColor, cornerRadius: 1.5, opacity: 0.9 }}
            />
          </SurfaceFrame>
          <SurfaceFrame
            tokens={preview.raised}
            cornerRadius={9}
            layout={{ flex: 1 }}
            contentLayout={{
              height: 18,
              alignItems: "center",
              justifyContent: "center",
              paddingLeft: 6,
              paddingRight: 6,
            }}
          >
            <View
              layout={{ width: "58%", height: 3 }}
              style={{
                background: preview.raisedForegroundColor,
                cornerRadius: 1.5,
                opacity: 0.75,
              }}
            />
          </SurfaceFrame>
        </View>
        <SurfaceFrame tokens={preview.tableSurface} cornerRadius={7}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: 11,
              paddingLeft: 6,
              paddingRight: 6,
            }}
            style={headerBackground === undefined ? undefined : { background: headerBackground }}
          >
            <View
              layout={{ flex: 1, height: 2.5 }}
              style={{
                background: theme.secondary,
                cornerRadius: 1.25,
                opacity: preview.table.headerBold ? 0.85 : 0.55,
              }}
            />
            {preview.table.columnRules ? (
              <View
                layout={{ width: 0.5, alignSelf: "stretch" }}
                style={{ background: preview.table.hairline }}
              />
            ) : null}
            <View
              layout={{ flex: 1, height: 2.5 }}
              style={{
                background: theme.secondary,
                cornerRadius: 1.25,
                opacity: preview.table.headerBold ? 0.85 : 0.55,
              }}
            />
          </View>
          <View layout={{ height: 0.5 }} style={{ background: preview.table.border }} />
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: 11,
              paddingLeft: 6,
              paddingRight: 6,
            }}
          >
            <View
              layout={{ flex: 1, height: 2.5 }}
              style={{ background: theme.tertiary, cornerRadius: 1.25, opacity: 0.6 }}
            />
            {preview.table.columnRules ? (
              <View
                layout={{ width: 0.5, alignSelf: "stretch" }}
                style={{ background: preview.table.hairline }}
              />
            ) : null}
            <View
              layout={{ flex: 1, height: 2.5 }}
              style={{ background: theme.tertiary, cornerRadius: 1.25, opacity: 0.6 }}
            />
          </View>
        </SurfaceFrame>
      </View>
      <Text
        fontSize={15}
        fontWeight={props.selected ? "bold" : "medium"}
        color={props.selected ? theme.foreground : theme.secondary}
        textAlign="center"
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {props.label}
      </Text>
    </>
  );
  if (props.selected) {
    return (
      <Pressable
        onPress={props.onSelect}
        layout={{ flex: 1, gap: 8, padding: 9, borderWidth: 2 }}
        style={{
          background: theme.surfaceTokens.selectionFill ?? theme.subtle,
          borderColor: theme.surfaceTokens.primaryFill ?? theme.primary,
          cornerRadius: 20,
        }}
      >
        {inner}
      </Pressable>
    );
  }
  return (
    <SurfaceFrame
      tokens={theme.surfaceTokens.card}
      cornerRadius={20}
      layout={{ flex: 1 }}
      contentLayout={{ padding: 10 }}
    >
      <Pressable onPress={props.onSelect} layout={{ gap: 8 }}>
        {inner}
      </Pressable>
    </SurfaceFrame>
  );
}

function previewColorsFor(
  themeId: ThemeId,
  appearance: MobileThemeAppearance,
  systemPalettes: MaterialYouPalettes | null,
) {
  if (themeId === "material-you" && systemPalettes !== null) {
    const p = systemPalettes[appearance];
    return { canvas: p.surface, accent: p.tertiary, messageAction: p.primary };
  }
  return getMobileThemePreviewColors(themeId, appearance);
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
  const colors = previewColorsFor(props.themeId, props.appearance, props.systemPalettes);
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ width: 66, height: 66, alignItems: "center", justifyContent: "center" }}
    >
      {/* The ring is its own view: rounding the Pressable would clip the badge at its corner. */}
      <View
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, width: 66, height: 66, borderWidth: 3 }}
        style={{ borderColor: props.selected ? theme.primary : "transparent", cornerRadius: 33 }}
      />
      <View
        layout={{ width: 56, height: 56, borderWidth: 1 }}
        style={{
          cornerRadius: 28,
          borderColor:
            props.appearance === "dark" ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.1)",
          background: {
            type: "linear-gradient",
            colors: [
              colors.accent,
              mixThemePreviewBase(colors, props.appearance),
              colors.messageAction,
            ],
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
            color={theme.foreground}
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
}) {
  const theme = useTheme();
  return (
    <SurfaceFrame
      tokens={theme.surfaceTokens.card}
      cornerRadius={24}
      layout={{ flex: 1 }}
      contentLayout={{
        gap: 12,
        paddingTop: 16,
        paddingBottom: 16,
        paddingLeft: 8,
        paddingRight: 8,
      }}
    >
      <Pressable
        onPress={() => void savePreferences({ lightThemeId: props.id, darkThemeId: props.id })}
        layout={{ gap: 12 }}
      >
        <View layout={{ flexDirection: "row", justifyContent: "center", gap: 8 }}>
          <Orb
            themeId={props.id}
            appearance="light"
            systemPalettes={props.systemPalettes}
            selected={props.lightSelected}
            onPress={() => void savePreferences({ lightThemeId: props.id })}
          />
          <Orb
            themeId={props.id}
            appearance="dark"
            systemPalettes={props.systemPalettes}
            selected={props.darkSelected}
            onPress={() => void savePreferences({ darkThemeId: props.id })}
          />
        </View>
        <Text fontSize={18} fontWeight="medium" color={theme.foreground} textAlign="center">
          {props.label}
        </Text>
      </Pressable>
    </SurfaceFrame>
  );
}

/** Discrete stepper + visual fill bar matching RN's FontSizeSliderRow at 120fps. */
function FontSizeSliderRow(props: {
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
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Icon name={props.icon} size={20} color={theme.icon} />
        <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
          {props.label}
        </Text>
        <Text fontSize={15} color={theme.secondary}>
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

function FontMenuRow<Id extends string>(props: {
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
      <Icon name={props.icon} size={20} color={theme.icon} />
      <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
        {props.label}
      </Text>
      <Text fontSize={15} color={theme.secondary}>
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
    <View layout={{ padding: 16, gap: 6 }} style={{ background: theme.screen }}>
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
        {...(typography.monoFont === undefined ? {} : { font: typography.monoFont })}
        color="#e4e4e7"
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {prompt}
      </Text>
    </View>
  );
}

export function AppearanceScreen() {
  const preferences = useAtomValue(preferencesAtom);
  const typography = useAppearanceTypography();
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const terminalFontSizeFormat = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const systemColorsAvailable = isSystemColorsAvailable();
  const systemPalettes = systemColorsAvailable ? readSystemColorPalettes() : null;
  const availableThemes = MOBILE_THEME_OPTIONS.filter(
    (option) => option.id !== "material-you" || systemColorsAvailable,
  );
  const surfaceStyleRows = Array.from({ length: Math.ceil(SURFACE_STYLES.length / 2) }, (_, row) =>
    SURFACE_STYLES.slice(row * 2, row * 2 + 2),
  );
  const themeRows = Array.from({ length: Math.ceil(availableThemes.length / 2) }, (_, row) =>
    availableThemes.slice(row * 2, row * 2 + 2),
  );
  const themeIds = { light: preferences.lightThemeId, dark: preferences.darkThemeId };
  const androidNavStyle: AndroidNavigationStyle = resolveAndroidNavigationStyle(
    preferences.androidNavigationStyle,
    Platform.OS === "android" ? t3Platform().deviceManufacturer() : null,
  );
  const { appearance } = typography;

  return (
    <ScrollPage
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

      <View key="style" layout={{ gap: 10 }}>
        <SectionLabel>{m(MOBILE_SURFACE_STYLE_LABEL)}</SectionLabel>
        {surfaceStyleRows.map((row) => (
          <View key={row[0]} layout={{ flexDirection: "row", gap: 10 }}>
            {row.map((styleId) => (
              <SurfaceStyleCard
                key={styleId}
                styleId={styleId}
                label={m(MOBILE_SURFACE_STYLE_LABELS[styleId])}
                selected={preferences.surfaceStyle === styleId}
                onSelect={() => void savePreferences({ surfaceStyle: styleId })}
              />
            ))}
          </View>
        ))}
      </View>

      <View key="themes" layout={{ gap: 12 }}>
        <SectionLabel>{m(msg("Themes"))}</SectionLabel>
        {themeRows.map((row) => (
          <View key={row[0]?.id} layout={{ flexDirection: "row", gap: 12 }}>
            {row.map((option) => (
              <ThemeCard
                key={option.id}
                id={option.id}
                label={themeName(option, m)}
                systemPalettes={systemPalettes}
                lightSelected={themeIds.light === option.id}
                darkSelected={themeIds.dark === option.id}
              />
            ))}
          </View>
        ))}
      </View>

      {Platform.OS === "android" ? (
        <GroupedSection
          key="android-nav"
          title={m(msg({ context: "navigation bar style" })`Navigation`)}
        >
          <ChoiceRow
            title="One UI"
            description={m(msg("Floating navigation with a separate compose button."))}
            selected={androidNavStyle === "one-ui"}
            onPress={() => void savePreferences({ androidNavigationStyle: "one-ui" })}
          />
          <ChoiceRow
            title="Material"
            description={m(msg("Standard Android navigation bar and side rail."))}
            selected={androidNavStyle === "material"}
            onPress={() => void savePreferences({ androidNavigationStyle: "material" })}
          />
        </GroupedSection>
      ) : null}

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
        <FontSizeSliderRow
          icon="textformat.size"
          label={m(msg("Text size"))}
          min={MIN_BASE_FONT_SIZE}
          max={MAX_BASE_FONT_SIZE}
          step={BASE_FONT_SIZE_STEP}
          value={appearance.baseFontSize}
          valueLabel={m(msg`${{ size: appearance.baseFontSize }} pt`)}
          onChange={(baseFontSize) => void savePreferences({ baseFontSize })}
        />
        <FontMenuRow
          icon="textformat"
          label={m(msg({ context: "settings row for the app typeface" })`Font`)}
          choices={FONT_CHOICES}
          selected={typography.fontId}
          onSelect={(fontId) => void savePreferences({ fontId })}
        />
        <FontMenuRow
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
          <FontSizeSliderRow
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
          <FontSizeSliderRow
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
    </ScrollPage>
  );
}
