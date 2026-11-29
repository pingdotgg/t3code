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
  try {
    startI18n();
    await setLanguage("de");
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
    const count = () =>
      /liegt (\S+) Commits/.exec(
        screen.container.querySelector("button")?.getAttribute("aria-label") ?? "",
      )?.[1];
    await vi.waitFor(() => expect(count()).toBe("1.234"));
  } finally {
    await setLanguage("en");
    __resetClientSettingsPersistenceForTests();
    // Restore the GT fallback locale for tests that render without an I18nProvider.
    initializeI18n(() => {});
  }
});
