import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  copyOfInstalledTheme,
  MAX_THEME_FILE_BYTES,
  readMobileThemeImport,
  withMobileTheme,
} from "@t3tools/client-runtime/theme-editor";
import { customThemesPatch } from "@t3tools/shared/mobileTheme";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { pickTextFile } from "../../state/composerAttachments.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import { startThemeEditor } from "./themeEditor.ts";

/** Adds or replaces a theme, and with `select` uses it where it has a palette. */
export function saveCustomTheme(theme: ThemeDefinition, select: boolean): void {
  const current = readPreferences();
  void savePreferences(
    customThemesPatch(
      current,
      withMobileTheme(current.customThemes, theme),
      select ? theme : undefined,
    ),
  );
}

async function removeCustomTheme(theme: ThemeDefinition) {
  const confirmed = await confirmAlert({
    title: mNow(msg`Remove “${{ label: theme.label }}”?`),
    message: mNow(msg("You can add it again from its file.")),
    confirmTitle: mNow(msg({ context: "verb, removes a theme" })`Remove`),
    destructive: true,
  });
  if (!confirmed) return;
  const current = readPreferences();
  void savePreferences(
    customThemesPatch(
      current,
      current.customThemes.filter(({ id }) => id !== theme.id),
    ),
  );
}

export function CustomThemeMenu(props: { readonly theme: ThemeDefinition }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  return (
    <EllipsisMenu
      accessibilityTitle={m(msg`Options for ${{ label: props.theme.label }}`)}
      items={[
        { id: "edit", title: m(msg("Edit theme")) },
        { id: "remove", title: m(msg("Remove theme")), destructive: true },
      ]}
      onSelect={(id) => {
        if (id === "remove") {
          void removeCustomTheme(props.theme);
          return;
        }
        startThemeEditor(props.theme);
        navigation.navigate("ThemeEditor");
      }}
    />
  );
}

async function addTheme(source: string, fileName: string | null) {
  const installed = readPreferences().customThemes;
  const { theme, replaces } = readMobileThemeImport(source, installed, mNow);
  if (!replaces) {
    saveCustomTheme(theme, true);
    return;
  }
  const choice = await showAlert(mNow(msg`“${{ label: theme.label }}” is already installed`), "", [
    { title: mNow(msg("Cancel")), style: "cancel" },
    { title: mNow(msg("Keep both")) },
    { title: mNow(msg("Update existing")) },
  ]);
  if (choice === 1) saveCustomTheme(copyOfInstalledTheme(theme, installed, fileName), true);
  else if (choice === 2) saveCustomTheme(theme, true);
}

async function addThemeFrom(source: "file" | "clipboard") {
  try {
    if (source === "file") {
      const file = await pickTextFile(MAX_THEME_FILE_BYTES);
      if (file !== null) await addTheme(file.text, file.name);
      return;
    }
    const text = (await t3Platform().pastedText()) ?? "";
    if (text.trim() === "") {
      void showAlert(mNow(msg("Nothing to paste")), mNow(msg("Copy a theme’s JSON first.")));
      return;
    }
    await addTheme(text, null);
  } catch (cause) {
    void showAlert(
      mNow(msg("Couldn’t add this theme")),
      errorDisplayMessage(cause, mNow) ?? mNow(msg("That theme file is invalid.")),
    );
  }
}

/** The last tile of the theme grid; its menu creates a theme or reads one. */
export function AddThemeCard() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  return (
    <View
      layout={{
        flex: 1,
        minHeight: 64,
        flexDirection: "row",
        gap: 8,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 24 }}
    >
      <Icon name="plus" size={24} color={theme.iconMuted} />
      <Text fontSize={18} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
        {m(msg("Add theme"))}
      </Text>
      <MenuOverlay
        accessibilityTitle={m(msg("Add theme"))}
        items={[
          { id: "create", title: m(msg("Create theme")), group: "", on: false },
          { id: "file", title: m(msg("Choose file")), group: "", on: false },
          { id: "clipboard", title: m(msg("Paste JSON")), group: "", on: false },
        ]}
        onSelect={(id) => {
          if (id !== "create") {
            void addThemeFrom(id === "file" ? "file" : "clipboard");
            return;
          }
          startThemeEditor(null);
          navigation.navigate("ThemeEditor");
        }}
      />
    </View>
  );
}
