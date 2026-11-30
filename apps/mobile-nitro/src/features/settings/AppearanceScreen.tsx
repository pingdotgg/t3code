import { useAtomValue } from "@effect/atom-react";
import {
  getMobileThemePreviewColors,
  MOBILE_THEME_OPTIONS,
  type MobileThemeAppearance,
} from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { mixThemePreviewBase } from "@t3tools/shared/themePreview";
import { Text, View } from "react-nitro-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import type { ThemeId, ThemePreference } from "../../state/preferences.logic.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { type Theme, themeFor, useTheme } from "../../ui/theme.ts";

// apps/mobile's ThemeAppearanceSection: a color-scheme picker with live previews, then a grid of
// color themes whose light and dark halves can be chosen separately.

const MODES: ReadonlyArray<{ readonly id: ThemePreference; readonly label: string }> = [
  { id: "auto", label: msg("System", { $context: "appearance follows the system" }) },
  { id: "light", label: msg("Light", { $context: "light appearance" }) },
  { id: "dark", label: msg("Dark", { $context: "dark appearance" }) },
];

// apps/mobile's THEME_NAMES: built-in theme names that translate; the rest are proper names.
const THEME_NAMES: Readonly<Record<string, string>> = {
  grove: msg("Grove", { $context: "color theme name" }),
  ocean: msg("Ocean", { $context: "color theme name" }),
  ember: msg("Ember", { $context: "color theme name" }),
  iris: msg("Iris", { $context: "color theme name" }),
};

function themeName(
  option: { readonly id: string; readonly label: string },
  resolve: MessageResolver,
) {
  const name = THEME_NAMES[option.id];
  return name === undefined ? option.label : resolve(name);
}

const THEMES = MOBILE_THEME_OPTIONS.filter(
  (option): option is { readonly id: ThemeId; readonly label: string } =>
    option.id !== "material-you",
);

// Two cards a row, like apps/mobile's 47% basis.
const THEME_ROWS = Array.from({ length: Math.ceil(THEMES.length / 2) }, (_, row) =>
  THEMES.slice(row * 2, row * 2 + 2),
);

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
    </Pressable>
  );
}

/** The theme's preview orb: its accent and action colors over its mixed base. */
function Orb(props: {
  readonly themeId: ThemeId;
  readonly appearance: MobileThemeAppearance;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const colors = getMobileThemePreviewColors(props.themeId, props.appearance);
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        width: 66,
        height: 66,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 3,
      }}
      style={{ borderColor: props.selected ? theme.primary : "transparent", cornerRadius: 33 }}
    >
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
            right: -2,
            bottom: -2,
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
          selected={props.lightSelected}
          onPress={() => void savePreferences({ lightThemeId: props.id })}
        />
        <Orb
          themeId={props.id}
          appearance="dark"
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

export function AppearanceScreen() {
  const preferences = useAtomValue(preferencesAtom);
  const theme = useTheme();
  const m = useMessages();
  const themeIds = { light: preferences.lightThemeId, dark: preferences.darkThemeId };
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
        {THEME_ROWS.map((row) => (
          <View key={row[0]?.id} layout={{ flexDirection: "row", gap: 12 }}>
            {row.map((option) => (
              <ThemeCard
                key={option.id}
                id={option.id}
                label={themeName(option, m)}
                lightSelected={themeIds.light === option.id}
                darkSelected={themeIds.dark === option.id}
              />
            ))}
          </View>
        ))}
      </View>
    </ScrollPage>
  );
}
