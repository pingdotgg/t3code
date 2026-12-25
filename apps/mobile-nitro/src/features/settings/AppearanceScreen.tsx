import { useAtomValue } from "@effect/atom-react";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import {
  getMobileThemePreviewColors,
  MOBILE_THEME_OPTIONS,
  type MobileThemeAppearance,
} from "@t3tools/shared/mobileTheme";
import { mixThemePreviewBase } from "@t3tools/shared/themePreview";
import { msg, type Msg } from "gt-i18n";
import { memo, useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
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
  type ThemeId,
  type ThemePreference,
} from "../../state/preferences.logic.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import {
  isSystemColorsAvailable,
  readSystemColorPalettes,
  type MaterialYouPalettes,
} from "../../ui/materialYou.ts";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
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

/** A bar `fraction` of its row wide, from the leading or trailing edge. */
function Bar(props: {
  readonly fraction: number;
  readonly height: number;
  readonly color: string;
  readonly trailing?: boolean;
}) {
  return (
    <View
      layout={{
        width: `${props.fraction * 100}%`,
        height: props.height,
        alignSelf: props.trailing ? "flex-end" : "flex-start",
      }}
      style={{ background: props.color, cornerRadius: props.height / 2 }}
    />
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
        <View layout={{ flex: 1, height: 3 }} style={{ background: t.muted, cornerRadius: 2 }} />
      </View>
      <View layout={{ flex: 1, justifyContent: "space-between", padding: 4 }}>
        <View layout={{ gap: 3 }}>
          <Bar fraction={0.72} height={5} color={t.subtleStrong} />
          <Bar fraction={0.46} height={5} color={t.subtleStrong} />
        </View>
        <View layout={{ gap: 3, paddingBottom: 6 }}>
          <Bar fraction={0.78} height={10} color={t.userBubble} trailing />
          <Bar fraction={0.38} height={3} color={t.muted} trailing />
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
) {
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
  const stops = orbGradient(props.themeId, props.appearance, props.systemPalettes);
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
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => void savePreferences({ lightThemeId: props.id, darkThemeId: props.id })}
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
  );
}

const FLAT_LIST_SKETCH_ROWS = [
  {
    key: "first",
    active: true,
    titleLayout: { height: 4, width: "82%" as const },
    detailLayout: { height: 3, width: "54%" as const },
  },
  {
    key: "second",
    active: false,
    titleLayout: { height: 4, width: "64%" as const },
    detailLayout: { height: 3, width: "44%" as const },
  },
  {
    key: "third",
    active: false,
    titleLayout: { height: 4, width: "74%" as const },
    detailLayout: { height: 3, width: "50%" as const },
  },
] as const;

const FOLDER_SKETCH_GROUPS = [
  {
    key: "primary",
    active: true,
    headerLayout: { height: 4, width: "48%" as const },
    rows: [
      { key: "primary:78", layout: { height: 3.5, width: "78%" as const } },
      { key: "primary:58", layout: { height: 3.5, width: "58%" as const } },
    ],
  },
  {
    key: "secondary",
    active: false,
    headerLayout: { height: 4, width: "40%" as const },
    rows: [{ key: "secondary:66", layout: { height: 3.5, width: "66%" as const } }],
  },
] as const;

const FLAT_SKETCH_LAYOUT = {
  flex: 1,
  justifyContent: "center" as const,
  gap: 5,
  padding: 8,
} as const;
const FLAT_SKETCH_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
  paddingLeft: 6,
  paddingRight: 6,
  paddingTop: 5,
  paddingBottom: 5,
} as const;
const FLAT_SKETCH_DOT_LAYOUT = { width: 8, height: 8 } as const;
const FLAT_SKETCH_LINES_LAYOUT = { flex: 1, gap: 3 } as const;

const FOLDER_SKETCH_LAYOUT = {
  flex: 1,
  justifyContent: "center" as const,
  gap: 6,
  padding: 8,
} as const;
const FOLDER_SKETCH_GROUP_LAYOUT = { gap: 4 } as const;
const FOLDER_SKETCH_HEADER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
} as const;
const FOLDER_SKETCH_DOT_LAYOUT = { width: 7, height: 7 } as const;
const FOLDER_SKETCH_SPACER_LAYOUT = { flex: 1 } as const;
const FOLDER_SKETCH_ROWS_LAYOUT = { paddingLeft: 12, gap: 3 } as const;
const FOLDER_SKETCH_ROW_LAYOUT = {
  paddingLeft: 5,
  paddingRight: 5,
  paddingTop: 4,
  paddingBottom: 4,
} as const;

const LIST_STYLE_CARD_LAYOUT = {
  flex: 1,
  justifyContent: "space-between" as const,
  gap: 10,
  padding: 12,
  borderWidth: 1,
} as const;
const LIST_STYLE_CARD_SELECTED_LAYOUT = {
  flex: 1,
  justifyContent: "space-between" as const,
  gap: 10,
  padding: 12,
  borderWidth: 2,
} as const;
const LIST_STYLE_FOOTER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
} as const;
const LIST_STYLE_RADIO_LAYOUT = {
  width: 20,
  height: 20,
  justifyContent: "center" as const,
  alignItems: "center" as const,
  borderWidth: 1.5,
} as const;
const LIST_STYLE_RADIO_SELECTED_LAYOUT = {
  width: 20,
  height: 20,
  justifyContent: "center" as const,
  alignItems: "center" as const,
  borderWidth: 0,
} as const;
const LIST_STYLE_LABEL_LAYOUT = { flexShrink: 1 } as const;

function buildListStyleStyles(theme: Theme) {
  return {
    sketchBg: {
      background: theme.screen,
      cornerRadius: 12,
      cornerCurve: "continuous" as const,
    },
    flatRowBg: { background: theme.subtle, cornerRadius: 6 },
    flatDotActive: { background: theme.primary, cornerRadius: 4 },
    flatDotMuted: { background: theme.tertiary, cornerRadius: 4 },
    flatTitleBar: { background: theme.secondary, cornerRadius: 2 },
    flatDetailBar: { background: theme.tertiary, cornerRadius: 1.5 },
    folderDotActive: { background: theme.primary, cornerRadius: 2 },
    folderDotMuted: { background: theme.secondary, cornerRadius: 2 },
    folderRowBg: { background: theme.subtle, cornerRadius: 4 },
    folderRowBar: { background: theme.secondary, cornerRadius: 1.75 },
    cardSelected: {
      background: theme.subtle,
      borderColor: theme.primary,
      cornerRadius: 24,
      cornerCurve: "continuous" as const,
    },
    cardUnselected: {
      background: theme.groupedCard,
      borderColor: theme.border,
      cornerRadius: 24,
      cornerCurve: "continuous" as const,
    },
    radioSelected: {
      background: theme.primary,
      borderColor: theme.tertiary,
      cornerRadius: 10,
    },
    radioUnselected: {
      background: theme.screenClear,
      borderColor: theme.tertiary,
      cornerRadius: 10,
    },
  };
}

const listStyleStylesCache = new WeakMap<Theme, ReturnType<typeof buildListStyleStyles>>();

function listStyleStyles(theme: Theme) {
  let styles = listStyleStylesCache.get(theme);
  if (styles === undefined) {
    styles = buildListStyleStyles(theme);
    listStyleStylesCache.set(theme, styles);
  }
  return styles;
}

const FlatListSketch = memo(function FlatListSketch() {
  const styles = listStyleStyles(useTheme());
  return (
    <View layout={FLAT_SKETCH_LAYOUT} style={styles.sketchBg}>
      {FLAT_LIST_SKETCH_ROWS.map((row) => (
        <View key={row.key} layout={FLAT_SKETCH_ROW_LAYOUT} style={styles.flatRowBg}>
          <View
            layout={FLAT_SKETCH_DOT_LAYOUT}
            style={row.active ? styles.flatDotActive : styles.flatDotMuted}
          />
          <View layout={FLAT_SKETCH_LINES_LAYOUT}>
            <View layout={row.titleLayout} style={styles.flatTitleBar} />
            <View layout={row.detailLayout} style={styles.flatDetailBar} />
          </View>
        </View>
      ))}
    </View>
  );
});

const ProjectFoldersSketch = memo(function ProjectFoldersSketch() {
  const theme = useTheme();
  const styles = listStyleStyles(theme);
  return (
    <View layout={FOLDER_SKETCH_LAYOUT} style={styles.sketchBg}>
      {FOLDER_SKETCH_GROUPS.map((group) => (
        <View key={group.key} layout={FOLDER_SKETCH_GROUP_LAYOUT}>
          <View layout={FOLDER_SKETCH_HEADER_LAYOUT}>
            <View
              layout={FOLDER_SKETCH_DOT_LAYOUT}
              style={group.active ? styles.folderDotActive : styles.folderDotMuted}
            />
            <View layout={group.headerLayout} style={styles.flatTitleBar} />
            <View layout={FOLDER_SKETCH_SPACER_LAYOUT} />
            <Icon name="chevron.down" size={8} color={theme.tertiary} />
          </View>
          <View layout={FOLDER_SKETCH_ROWS_LAYOUT}>
            {group.rows.map((row) => (
              <View key={row.key} layout={FOLDER_SKETCH_ROW_LAYOUT} style={styles.folderRowBg}>
                <View layout={row.layout} style={styles.folderRowBar} />
              </View>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
});

function ListStyleCard(props: {
  readonly mode: "flat" | "folders";
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const styles = listStyleStyles(theme);
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={props.selected ? LIST_STYLE_CARD_SELECTED_LAYOUT : LIST_STYLE_CARD_LAYOUT}
      style={props.selected ? styles.cardSelected : styles.cardUnselected}
    >
      {props.mode === "flat" ? <FlatListSketch /> : <ProjectFoldersSketch />}
      <View layout={LIST_STYLE_FOOTER_LAYOUT}>
        <View
          layout={props.selected ? LIST_STYLE_RADIO_SELECTED_LAYOUT : LIST_STYLE_RADIO_LAYOUT}
          style={props.selected ? styles.radioSelected : styles.radioUnselected}
        >
          {props.selected ? (
            <Icon name="checkmark" size={11} color={theme.primaryForeground} />
          ) : null}
        </View>
        <Text
          fontSize={14}
          fontWeight={props.selected ? "semibold" : "medium"}
          color={props.selected ? theme.foreground : theme.secondary}
          numberOfLines={2}
          layout={LIST_STYLE_LABEL_LAYOUT}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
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
        iosRenderer="core-text"
        ellipsizeMode="tail"
      >
        {prompt}
      </Text>
    </View>
  );
}

export function AppearanceScreen() {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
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
  const themeRows = Array.from({ length: Math.ceil(availableThemes.length / 2) }, (_, row) =>
    availableThemes.slice(row * 2, row * 2 + 2),
  );
  const themeIds = { light: preferences.lightThemeId, dark: preferences.darkThemeId };
  const [belowFoldReady, setBelowFoldReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setBelowFoldReady(true));
    return () => cancelAnimationFrame(id);
  }, []);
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

      {belowFoldReady ? (
        <>
          <View key="thread-list" layout={{ gap: 12 }}>
            <View layout={{ gap: 8 }}>
              <SectionLabel>{m(msg("Thread list"))}</SectionLabel>
              <View layout={{ flexDirection: "row", gap: 12 }}>
                <ListStyleCard
                  mode="flat"
                  label={m(msg("Flat list"))}
                  selected={!preferences.boringSidebarEnabled}
                  disabled={!preferencesLoaded}
                  onPress={() => void savePreferences({ boringSidebarEnabled: false })}
                />
                <ListStyleCard
                  mode="folders"
                  label={m(msg("Project folders"))}
                  selected={preferences.boringSidebarEnabled}
                  disabled={!preferencesLoaded}
                  onPress={() => void savePreferences({ boringSidebarEnabled: true })}
                />
              </View>
            </View>
            <GroupedSection>
              {preferences.boringSidebarEnabled ? (
                <ToggleRow
                  icon="list.bullet.indent"
                  title={m(msg("Two-line folder rows"))}
                  description={m(
                    msg(
                      "Show folder threads on two lines: the title, then the items you place in Thread rows.",
                    ),
                  )}
                  value={preferencesLoaded ? preferences.boringSidebarMultilineRows : null}
                  onChange={(boringSidebarMultilineRows) =>
                    void savePreferences({ boringSidebarMultilineRows })
                  }
                />
              ) : (
                <ToggleRow
                  icon="bolt.circle"
                  title={m(msg("Working section"))}
                  description={m(
                    msg("Group active agent runs into a collapsible Working section."),
                  )}
                  value={preferencesLoaded ? preferences.workingShelfEnabled : null}
                  onChange={(workingShelfEnabled) => void savePreferences({ workingShelfEnabled })}
                />
              )}
              <GroupedRow
                icon="text.alignleft"
                title={m(msg("Thread rows"))}
                chevron
                onPress={() => navigation.push("ThreadRows")}
              />
            </GroupedSection>
          </View>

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
