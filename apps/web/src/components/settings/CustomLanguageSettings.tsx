import {
  MAX_LANGUAGE_FILE_BYTES,
  languageCatalogKeys,
  makeLanguageUpdate,
  parseCustomLanguage,
  summarizeLanguage,
  type CustomLanguage,
  type LanguageCoverage,
  type LanguageSources,
} from "@t3tools/client-runtime/customLanguages";
import { useGT } from "gt-react";
import { DownloadIcon, UploadIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";

import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import {
  getCustomLanguages,
  installCustomLanguage,
  removeCustomLanguage,
  subscribeCustomLanguages,
} from "../../i18n/customLanguages";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../i18n/locales";
import { loadLanguageSources } from "../../i18n/languageSources";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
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
  const [text, sources] = await Promise.all([file.text(), loadLanguageSources()]);
  const language = parseCustomLanguage(text, sources, SUPPORTED_LOCALES, "web");
  return language ? { language, sources } : undefined;
}

async function downloadLanguageUpdate(language: CustomLanguage) {
  const sources = await loadLanguageSources();
  const update = makeLanguageUpdate(language, sources, "web");
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(update, null, 2) + "\n"], { type: "application/json" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${language.locale}-updated.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function LanguageCoverageRows({
  coverage,
  reviewing = false,
}: {
  coverage: LanguageCoverage;
  reviewing?: boolean;
}) {
  const gt = useGT();
  const labels = {
    messages: gt("Web and desktop interface"),
    mobileMessages: gt("Mobile interface"),
    desktopMessages: gt("Desktop menus and dialogs"),
  };
  return (
    <dl className="space-y-1">
      {languageCatalogKeys.map((key) => (
        <div key={key} className="flex flex-wrap justify-between gap-x-3">
          <dt>{labels[key]}</dt>
          <dd className="text-muted-foreground">
            {reviewing
              ? gt(
                  "{added} added · {updated} updated · {removed} removed · {missing} missing",
                  coverage[key],
                )
              : gt("{missing} missing", coverage[key])}
            {coverage[key].review > 0 && <> · {gt("{review} outdated", coverage[key])}</>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function CustomLanguageSettings() {
  const gt = useGT();
  const languages = useCustomLanguages();
  const inputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [sources, setSources] = useState<LanguageSources>();
  const [pending, setPending] = useState<{
    language: CustomLanguage;
    coverage: LanguageCoverage;
  }>();
  const hasLanguages = languages.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load catalog assets on entering settings to compare installed files against the current app version.
  useEffect(() => {
    if (hasLanguages) void loadLanguageSources().then(setSources, () => {});
  }, [hasLanguages]);

  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (file.size > MAX_LANGUAGE_FILE_BYTES) {
      toastManager.add({ type: "error", title: gt("Language files must be 4 MB or smaller.") });
      return;
    }
    setImporting(true);
    try {
      const result = await readCustomLanguage(file);
      if (!result) {
        toastManager.add({
          type: "error",
          title: gt("This file needs a new locale, a name, and matching translations."),
        });
      } else {
        const { language, sources } = result;
        const previous = getCustomLanguages().find(({ locale }) => locale === language.locale);
        setSources(sources);
        setPending({ language, coverage: summarizeLanguage(language, previous, sources, "web") });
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

  async function applyImport(language: CustomLanguage) {
    setPending(undefined);
    try {
      installCustomLanguage(language);
      await selectCustomLanguage(language.locale);
    } catch {
      toastManager.add({ type: "error", title: gt("Could not import the language file.") });
    }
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
      {languages.map((language) => {
        const { locale, name, messages, total } = language;
        const coverage = sources
          ? summarizeLanguage(language, undefined, sources, "web")
          : language.coverage;
        return (
          <SettingsRow
            key={locale}
            title={name}
            description={
              coverage
                ? locale
                : gt("{locale} · {missing} missing in this interface", {
                    locale,
                    missing: Math.max(0, total - Object.keys(messages).length),
                  })
            }
            control={
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void downloadLanguageUpdate(language).catch(() => {
                      toastManager.add({
                        type: "error",
                        title: gt("Could not download the updated language file."),
                      });
                    });
                  }}
                >
                  <DownloadIcon />
                  {gt("Download updated file")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={gt("Remove {language}", { language: name })}
                  onClick={() => void remove(locale)}
                >
                  {gt("Remove")}
                </Button>
              </div>
            }
          >
            {coverage && (
              <div className="text-xs">
                <LanguageCoverageRows coverage={coverage} />
              </div>
            )}
          </SettingsRow>
        );
      })}
      <Dialog
        open={pending !== undefined}
        onOpenChange={(open) => {
          if (!open) setPending(undefined);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt("Review language file")}</DialogTitle>
            <DialogDescription>{pending?.language.name}</DialogDescription>
          </DialogHeader>
          {pending && (
            <DialogPanel>
              <LanguageCoverageRows coverage={pending.coverage} reviewing />
            </DialogPanel>
          )}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>{gt("Cancel")}</DialogClose>
            <Button
              onClick={() => {
                if (pending) void applyImport(pending.language);
              }}
            >
              {gt("Apply language file")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
