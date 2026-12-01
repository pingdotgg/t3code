import {
  MAX_LANGUAGE_FILE_BYTES,
  parseCustomLanguage,
} from "@t3tools/client-runtime/customLanguages";
import { useGT } from "gt-react";
import { UploadIcon } from "lucide-react";
import { useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";

import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import {
  getCustomLanguages,
  installCustomLanguage,
  removeCustomLanguage,
  subscribeCustomLanguages,
} from "../../i18n/customLanguages";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../i18n/locales";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

export function useCustomLanguages() {
  return useSyncExternalStore(subscribeCustomLanguages, getCustomLanguages);
}

export function selectCustomLanguage(locale: string): Promise<void> {
  const custom = getCustomLanguages().find((entry) => entry.locale === locale);
  return updateClientSettings({
    language: locale,
    ...(window.desktopBridge && custom?.desktopMessages
      ? { customDesktopLanguage: { locale, messages: custom.desktopMessages } }
      : {}),
  });
}

async function readCustomLanguage(file: File) {
  const { default: source } = await import("../../i18n/translations/en.json");
  return parseCustomLanguage(await file.text(), source, SUPPORTED_LOCALES, "web");
}

export function CustomLanguageSettings() {
  const gt = useGT();
  const languages = useCustomLanguages();
  const inputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (file.size > MAX_LANGUAGE_FILE_BYTES) {
      toastManager.add({ type: "error", title: gt("Language files must be 2 MB or smaller.") });
      return;
    }
    setImporting(true);
    try {
      const language = await readCustomLanguage(file);
      if (!language) {
        toastManager.add({
          type: "error",
          title: gt("This file needs a new locale, a name, and matching translations."),
        });
      } else {
        installCustomLanguage(language);
        await selectCustomLanguage(language.locale);
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title:
          error instanceof SyntaxError
            ? gt("The language file is not valid JSON.")
            : gt("Could not import the language file."),
      });
    }
    setImporting(false);
  }

  async function remove(locale: string) {
    try {
      removeCustomLanguage(locale);
      const current = getClientSettings();
      if (current.language === locale || current.customDesktopLanguage?.locale === locale) {
        await updateClientSettings({
          language: current.language === locale ? DEFAULT_LOCALE : current.language,
          customDesktopLanguage: { locale: DEFAULT_LOCALE, messages: {} },
        });
      }
    } catch {
      toastManager.add({ type: "error", title: gt("Could not remove the language file.") });
    }
  }

  return (
    <>
      <SettingsRow
        title={gt("Custom languages")}
        description={gt(
          "Import a JSON language file for this client. Missing translations use English.",
        )}
        control={
          <>
            <input
              ref={inputRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={importFile}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={importing}
              onClick={() => inputRef.current?.click()}
            >
              <UploadIcon />
              {gt("Import language file")}
            </Button>
          </>
        }
      />
      {languages.map(({ locale, name, messages, total }) => (
        <SettingsRow
          key={locale}
          title={name}
          description={gt("{locale} · {count} of {total} messages translated", {
            locale,
            count: Object.keys(messages).length,
            total,
          })}
          control={
            <Button
              size="sm"
              variant="outline"
              aria-label={gt("Remove {language}", { language: name })}
              onClick={() => void remove(locale)}
            >
              {gt("Remove")}
            </Button>
          }
        />
      ))}
    </>
  );
}
