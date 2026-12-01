import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  MAX_LANGUAGE_FILE_BYTES,
  languageCatalogKeys,
  makeLanguageUpdate,
  parseCustomLanguage,
  summarizeLanguage,
  type CustomLanguage,
} from "@t3tools/client-runtime/customLanguages";
import { useState } from "react";
import { Alert } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useGT } from "gt-react-native";
import { useLanguagePreference } from "../../i18n/I18nProvider";
import { SYSTEM_LANGUAGE, nativeLanguageName } from "@t3tools/client-runtime/locales";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../i18n/locales";
import { loadLanguageSources } from "../../i18n/languageSources";
import {
  installCustomLanguage,
  removeCustomLanguage,
  useCustomLanguages,
} from "../../i18n/customLanguages";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

async function pickCustomLanguage() {
  const { getDocumentAsync } = await import("expo-document-picker");
  const picked = await getDocumentAsync({ copyToCacheDirectory: true });
  const asset = picked.assets?.[0];
  if (!asset) return { status: "cancelled" } as const;
  const { File } = await import("expo-file-system");
  const file = new File(asset.uri);
  if (file.size > MAX_LANGUAGE_FILE_BYTES) return { status: "too-large" } as const;
  const entry = parseCustomLanguage(
    await file.text(),
    loadLanguageSources(),
    SUPPORTED_LOCALES,
    "mobile",
  );
  return entry ? ({ status: "ready", entry } as const) : ({ status: "invalid" } as const);
}

async function shareLanguageUpdate(language: CustomLanguage) {
  const { File, Paths } = await import("expo-file-system");
  const { isAvailableAsync, shareAsync } = await import("expo-sharing");
  if (!(await isAvailableAsync())) return false;
  const update = makeLanguageUpdate(language, loadLanguageSources(), "mobile");
  const file = new File(Paths.cache, `${language.locale}-updated.json`);
  file.create({ overwrite: true });
  await file.write(JSON.stringify(update, null, 2) + "\n");
  await shareAsync(file.uri, { mimeType: "application/json", UTI: "public.json" });
  return true;
}

/** General's row that opens the language picker, showing the current choice. */
export function LanguageSettingsSection() {
  const gt = useGT();
  const language = useLanguagePreference();
  const custom = useCustomLanguages().find(({ locale }) => locale === language);
  return (
    <SettingsSection>
      <SettingsRow
        icon="globe"
        label={gt("Language")}
        value={
          custom?.name ??
          (SUPPORTED_LOCALES.includes(language)
            ? nativeLanguageName(language)
            : gt("System default"))
        }
        target="SettingsLanguage"
      />
    </SettingsSection>
  );
}

export function SettingsLanguageRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const language = useLanguagePreference();
  const custom = useCustomLanguages();
  const [busy, setBusy] = useState(false);
  const sources = custom.length > 0 ? loadLanguageSources() : undefined;
  const labels = {
    messages: gt("Web and desktop interface"),
    mobileMessages: gt("Mobile interface"),
    desktopMessages: gt("Desktop menus and dialogs"),
  };
  const options = [
    { language: SYSTEM_LANGUAGE, label: gt("System default") },
    ...SUPPORTED_LOCALES.map((locale) => ({ language: locale, label: nativeLanguageName(locale) })),
    ...custom.map(({ locale, name }) => ({ language: locale, label: name })),
  ];

  async function importLanguage() {
    setBusy(true);
    try {
      const result = await pickCustomLanguage();
      if (result.status === "too-large") {
        Alert.alert(gt("Language files must be 4 MB or smaller."));
      } else if (result.status === "invalid") {
        Alert.alert(gt("This file needs a new locale, a name, and matching translations."));
      } else if (result.status === "ready") {
        const entry = result.entry;
        const previous = custom.find(({ locale }) => locale === entry.locale);
        const coverage = summarizeLanguage(entry, previous, loadLanguageSources(), "mobile");
        const description = languageCatalogKeys
          .map((key) => {
            const stats = coverage[key];
            return gt(
              "{interface}: {added} added, {updated} updated, {removed} removed, {missing} missing, {review} outdated",
              {
                interface: labels[key],
                ...stats,
              },
            );
          })
          .join("\n");
        Alert.alert(gt("Review language file"), `${entry.name}\n\n${description}`, [
          { text: gt("Cancel"), style: "cancel" },
          { text: gt("Apply language file"), onPress: () => void applyImport(entry) },
        ]);
      }
    } catch (error) {
      Alert.alert(
        error instanceof SyntaxError
          ? gt("The language file is not valid JSON.")
          : gt("Could not import the language file."),
      );
    }
    setBusy(false);
  }

  async function applyImport(entry: CustomLanguage) {
    setBusy(true);
    try {
      await installCustomLanguage(entry);
      await savePreferences({ language: entry.locale });
    } catch {
      Alert.alert(gt("Could not import the language file."));
    }
    setBusy(false);
  }

  async function download(entry: CustomLanguage) {
    setBusy(true);
    try {
      if (!(await shareLanguageUpdate(entry))) {
        Alert.alert(gt("File sharing is unavailable on this device."));
      }
    } catch {
      Alert.alert(gt("Could not export the updated language file."));
    }
    setBusy(false);
  }

  async function remove(locale: string) {
    setBusy(true);
    try {
      await removeCustomLanguage(locale);
      if (language === locale) await savePreferences({ language: DEFAULT_LOCALE });
    } catch {
      Alert.alert(gt("Could not remove the language file."));
    }
    setBusy(false);
  }

  return (
    <SettingsScreen title={gt("Language")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          {options.map((option, index) => (
            <SettingsChoiceRow
              key={option.language}
              label={option.label}
              selected={preferencesReady && language === option.language}
              separated={index > 0}
              disabled={!preferencesReady || busy}
              onPress={() => {
                void savePreferences({ language: option.language });
              }}
            />
          ))}
        </SettingsSection>
        <SettingsSection>
          <SettingsRow
            icon="globe"
            label={gt("Import language file")}
            value={gt("Missing translations use English.")}
            valuePosition="below"
            disabled={!preferencesReady || busy}
            onPress={() => void importLanguage()}
          />
        </SettingsSection>
        {custom.map((entry) => {
          const { locale, name } = entry;
          const coverage = sources
            ? summarizeLanguage(entry, undefined, sources, "mobile")
            : entry.coverage;
          const description = coverage
            ? languageCatalogKeys
                .map((key) =>
                  coverage[key].review > 0
                    ? gt("{interface}: {missing} missing, {review} outdated", {
                        interface: labels[key],
                        ...coverage[key],
                      })
                    : gt("{interface}: {missing} missing", {
                        interface: labels[key],
                        ...coverage[key],
                      }),
                )
                .join("\n")
            : gt("{missing} missing in this interface", {
                missing: Math.max(0, entry.total - Object.keys(entry.messages).length),
              });
          return (
            <SettingsSection key={locale}>
              <SettingsRow
                icon="globe"
                label={gt("Export updated file for {language}", { language: name })}
                value={description}
                valuePosition="below"
                disabled={!preferencesReady || busy}
                onPress={() => void download(entry)}
              />
              <SettingsRow
                key={locale}
                icon="trash"
                label={gt("Remove {language}", { language: name })}
                disabled={!preferencesReady || busy}
                onPress={() => {
                  Alert.alert(gt("Remove {language}", { language: name }), undefined, [
                    { text: gt("Cancel"), style: "cancel" },
                    {
                      text: gt("Remove"),
                      style: "destructive",
                      onPress: () => void remove(locale),
                    },
                  ]);
                }}
              />
            </SettingsSection>
          );
        })}
      </ScrollView>
    </SettingsScreen>
  );
}
