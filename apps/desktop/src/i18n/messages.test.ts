import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { msg } from "gt-i18n";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

const fileMenuLabel = msg("File", { $context: "menu bar title" });

const setup = (preferredSystemLanguages: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    vi.resetModules();
    const [messages, ElectronApp] = yield* Effect.promise(() =>
      Promise.all([import("./messages.ts"), import("../electron/ElectronApp.ts")]),
    );
    const electronApp = {
      ...ElectronApp.make,
      preferredSystemLanguages: Effect.succeed(preferredSystemLanguages),
    };
    return {
      ...messages,
      applyLanguage: (language: string) =>
        messages
          .applyLanguage(language)
          .pipe(Effect.provideService(ElectronApp.ElectronApp, electronApp)),
    };
  });

it.effect("loads the Turkish catalog for an explicit selection and interpolates messages", () =>
  Effect.gen(function* () {
    const { applyLanguage, m } = yield* setup(["en-US"]);
    yield* applyLanguage("tr");

    expect(m(fileMenuLabel)).toBe("Dosya");
    expect(
      m(msg("Downloading {version} ({percent}%). T3 Code restarts when the download is done."), {
        version: "1.2.3",
        percent: "42",
      }),
    ).toBe("1.2.3 indiriliyor (%42). İndirme tamamlandığında T3 Code yeniden başlatılacak.");
    expect(m(msg("Untranslated path: {path}"), { path: "/example" })).toBe(
      "Untranslated path: /example",
    );
  }),
);

it.effect("follows system language order and notifies listeners only on locale changes", () =>
  Effect.gen(function* () {
    const { applyLanguage, m, onLocaleChange } = yield* setup(["nl-NL", "tr-TR", "en-US"]);
    expect(m(fileMenuLabel)).toBe("File");
    const labels: string[] = [];
    const unsubscribe = onLocaleChange(() => labels.push(m(fileMenuLabel)));

    yield* applyLanguage("system");
    yield* applyLanguage("tr");
    yield* applyLanguage("en");
    yield* applyLanguage("system");

    expect(labels).toEqual(["Dosya", "File", "Dosya"]);
    unsubscribe();
    yield* applyLanguage("en");
    expect(m(fileMenuLabel)).toBe("File");
    expect(labels).toHaveLength(3);
  }),
);

it.effect("keeps the latest locale when an earlier catalog finishes loading later", () =>
  Effect.gen(function* () {
    const { applyLanguage, m, onLocaleChange } = yield* setup(["en-US"]);
    const catalogStarted = Promise.withResolvers<void>();
    const finishCatalog = Promise.withResolvers<void>();
    vi.doMock(import("./translations/fr.json"), async (importOriginal) => {
      catalogStarted.resolve();
      await finishCatalog.promise;
      return importOriginal();
    });
    const labels: string[] = [];
    const unsubscribe = onLocaleChange(() => labels.push(m(fileMenuLabel)));

    try {
      const earlierRequest = yield* applyLanguage("fr").pipe(Effect.forkChild);
      yield* Effect.promise(() => catalogStarted.promise);
      yield* applyLanguage("tr");
      finishCatalog.resolve();
      yield* Fiber.join(earlierRequest);

      expect(m(fileMenuLabel)).toBe("Dosya");
      expect(labels).toEqual(["Dosya"]);
    } finally {
      unsubscribe();
      finishCatalog.resolve();
      vi.doUnmock("./translations/fr.json");
    }
  }),
);
