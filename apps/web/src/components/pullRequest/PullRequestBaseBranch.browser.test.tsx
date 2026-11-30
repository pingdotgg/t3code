import type { ClientSettings } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  updateClientSettings,
} from "~/hooks/useSettings";
import { I18nProvider } from "~/i18n/I18nProvider";
import { initializeI18n } from "~/i18n/initializeI18n";
import { startI18n, whenLocaleReady } from "~/i18n/runtime";
import { ensureLocalApi } from "~/localApi";
import { PullRequestBaseBranch } from "./PullRequestBaseBranch";

it("groups the commits-behind count in the app language, not the browser's", async () => {
  const { persistence } = ensureLocalApi();
  let savedSettings: ClientSettings | null = null;
  using _readSettings = vi
    .spyOn(persistence, "getClientSettings")
    .mockImplementation(async () => savedSettings);
  using _writeSettings = vi
    .spyOn(persistence, "setClientSettings")
    .mockImplementation(async (settings) => {
      savedSettings = settings;
    });
  __resetClientSettingsPersistenceForTests();
  const setLanguage = async (language: string) => {
    await act(async () => {
      await updateClientSettings({ language });
      await whenLocaleReady();
    });
  };
  // Pick an app language whose grouping differs from the browser's, so the browser locale cannot pass.
  const [language, expected] =
    new Intl.NumberFormat().format(1234) === "1.234" ? ["en", "1,234"] : ["de", "1.234"];
  try {
    startI18n();
    await setLanguage(language);
    await using screen = await render(
      <I18nProvider>
        <PullRequestBaseBranch
          baseBranch="main"
          freshness={{ behindBy: 1234, methods: [] }}
          stacked={false}
          pending={false}
          onUpdate={() => {}}
        />
      </I18nProvider>,
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector("button")?.getAttribute("aria-label")).toContain(
        expected,
      ),
    );
  } finally {
    await setLanguage("en");
    __resetClientSettingsPersistenceForTests();
    // Restore the GT fallback locale for tests that render without an I18nProvider.
    initializeI18n(() => {});
  }
});
