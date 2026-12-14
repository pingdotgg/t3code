import { initializeGT, useGT } from "gt-react";
import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { I18nProvider, useFormattingLocale } from "./I18nProvider";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";
import { getActiveLocale } from "./messages";
import { startI18n, whenLocaleReady } from "./runtime";

// A catalog that cannot be fetched, as when the chunk request fails offline.
initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations: async (locale: string) => {
    if (locale === "fr") throw new Error("offline");
    return (await import(`./translations/${locale}.json`)).default;
  },
});

// The runtime rereads the setting on `languagechange`, as it does when the setting changes.
function setLanguage(language: string) {
  __setClientSettingsForTests({ ...getClientSettings(), language });
  window.dispatchEvent(new Event("languagechange"));
}

function Editor() {
  const gt = useGT();
  return <input aria-label={gt`Terminal input`} data-formatting={useFormattingLocale()} />;
}

it("keeps the language, formatting locale and editor when a catalog fails to load", async () => {
  setLanguage("de");
  startI18n();
  await whenLocaleReady();
  await using screen = await render(
    <I18nProvider>
      <Editor />
    </I18nProvider>,
    { locale: false },
  );
  const editor = screen.container.querySelector("input")!;
  editor.value = "draft";
  expect(editor.getAttribute("aria-label")).toBe("Terminal-Eingabe");

  setLanguage("fr");
  await whenLocaleReady();
  await screen.rerender(
    <I18nProvider>
      <Editor />
    </I18nProvider>,
  );

  expect(getActiveLocale()).toBe("de");
  const after = screen.container.querySelector("input")!;
  expect(after).toBe(editor);
  expect(after.value).toBe("draft");
  expect(after.getAttribute("aria-label")).toBe("Terminal-Eingabe");
  expect(after.dataset.formatting).toBe("de");
});
