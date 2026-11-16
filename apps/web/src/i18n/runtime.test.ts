import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const settings = vi.hoisted(() => ({
  language: "system",
  changed: undefined as (() => void) | undefined,
}));

const getTranslationsSnapshotMock = vi.hoisted(() =>
  vi.fn(async (locale: string): Promise<Record<string, Record<string, string>>> => ({
    [locale]: { greeting: locale },
  })),
);

vi.mock("gt-react", () => ({
  getTranslationsSnapshot: getTranslationsSnapshotMock,
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => ({ language: settings.language }),
  subscribeClientSettings: (listener: () => void) => {
    settings.changed = listener;
    return () => {};
  },
}));
vi.mock("./initializeI18n", () => ({ initializeI18n: () => {} }));
vi.mock("./messages", () => ({ setActiveLocale: () => {} }));

describe("startI18n", () => {
  let languages: string[];

  beforeEach(() => {
    vi.resetModules();
    settings.language = "system";
    settings.changed = undefined;
    getTranslationsSnapshotMock
      .mockReset()
      .mockImplementation(async (locale: string) => ({ [locale]: { greeting: locale } }));
    languages = ["en-US"];
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("navigator", {
      get languages() {
        return languages;
      },
    });
    vi.stubGlobal("document", { documentElement: { lang: "en", dir: "ltr" } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("activates RTL with its catalog and ignores a stale Hebrew load after switching back", async () => {
    settings.language = "en";
    const documentElement = { lang: "en", dir: "ltr" };
    vi.stubGlobal("document", { documentElement });
    const translations = { "0a75e464d833bca8": "הגדרות" };
    let finishHebrew = () => {};
    const pending = new Promise<{ he: typeof translations }>((resolve) => {
      finishHebrew = () => resolve({ he: translations });
    });
    getTranslationsSnapshotMock.mockReturnValueOnce(pending);
    const runtime = await import("./runtime");
    runtime.startI18n();
    await runtime.whenLocaleReady();

    settings.language = "he";
    settings.changed?.();
    const hebrewReady = runtime.whenLocaleReady();
    expect(runtime.getI18nSnapshot().locale).toBe("en");
    expect(documentElement.dir).toBe("ltr");

    settings.language = "en";
    settings.changed?.();
    await runtime.whenLocaleReady();
    finishHebrew();
    await hebrewReady;
    expect(runtime.getI18nSnapshot().locale).toBe("en");
    expect(documentElement.dir).toBe("ltr");

    settings.language = "he";
    settings.changed?.();
    await runtime.whenLocaleReady();
    expect(runtime.getI18nSnapshot().locale).toBe("he");
    expect(documentElement.dir).toBe("rtl");

    settings.language = "en";
    settings.changed?.();
    await runtime.whenLocaleReady();
    expect(documentElement.dir).toBe("ltr");
  });
});
