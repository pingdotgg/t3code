import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { msg, part, plural } from "gt-i18n";
import { vi } from "vite-plus/test";
import { snapShotShortcutSystemConflict } from "../snapShot/snapShot.ts";
import { isPortalShortcutError, portalShortcutTrigger } from "../snapShot/linuxCaptureSession.ts";

vi.mock("electron", () => ({}));

const fileMenuLabel = msg({ context: "menu bar title" })`File`;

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
    const copyShortcut = {
      key: "c",
      modKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    };
    expect(snapShotShortcutSystemConflict(copyShortcut, m)).toBe(
      "Çoğu uygulamada bu kısayol “Kopyala” komutunu çalıştırır.",
    );
    expect(
      m(
        msg`Downloading ${{ version: "1.2.3" }} (${{ percent: "42" }}%). T3 Code restarts when the download is done.`,
      ),
    ).toBe("1.2.3 indiriliyor (%42). İndirme tamamlandığında T3 Code yeniden başlatılacak.");
    expect(m(msg`Untranslated path: ${{ path: "/example" }}`)).toBe("Untranslated path: /example");
    yield* applyLanguage("en");
    expect(snapShotShortcutSystemConflict(copyShortcut, m)).toBe(
      "This shortcut is Copy in most apps.",
    );
  }),
);

it.effect("keeps portal shortcut errors English and translates them when shown", () =>
  Effect.gen(function* () {
    const { applyLanguage, m } = yield* setup(["en-US"]);
    yield* applyLanguage("tr");
    const error = yield* Effect.flip(
      Effect.try({
        try: () =>
          portalShortcutTrigger({
            key: "unknown-key",
            modKey: true,
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
            metaKey: false,
          }),
        catch: (cause) => (isPortalShortcutError(cause) ? cause : undefined),
      }),
    );

    expect(error?.message).toBe(
      "This key isn't supported as a Wayland capture shortcut. Choose another key.",
    );
    if (!error) return;
    expect(m(error.key)).not.toBe(error.message);
    yield* applyLanguage("en");
    expect(m(error.key)).toBe(error.message);
  }),
);

it.effect("follows system language order and notifies listeners only on locale changes", () =>
  Effect.gen(function* () {
    const { applyLanguage, m, onLocaleChange } = yield* setup(["nl-NL", "tr-TR", "en-US"]);
    expect(m(fileMenuLabel)).toBe("File");
    const labels: string[] = [];
    const unsubscribe = onLocaleChange(() => labels.push(m(fileMenuLabel)));

    try {
      yield* applyLanguage("system");
      yield* applyLanguage("tr");
      yield* applyLanguage("en");
      yield* applyLanguage("system");

      expect(labels).toEqual(["Dosya", "File", "Dosya"]);
    } finally {
      unsubscribe();
    }
    yield* applyLanguage("en");
    expect(m(fileMenuLabel)).toBe("File");
    expect(labels).toHaveLength(3);
  }),
);

it.effect("replaces the active catalog as the desktop language changes", () =>
  Effect.gen(function* () {
    const { applyLanguage, m } = yield* setup(["en-US"]);

    for (const [language, label] of [
      ["tr", "Dosya"],
      ["de", "Datei"],
      ["es", "Archivo"],
      ["fr", "Fichier"],
      ["ja", "ファイル"],
      ["ko", "파일"],
      ["pl", "Plik"],
      ["pt-BR", "Arquivo"],
      ["ru", "Файл"],
      ["sv", "Arkiv"],
      ["zh", "文件"],
      ["tr", "Dosya"],
    ] as const) {
      yield* applyLanguage(language);
      expect(m(fileMenuLabel), language).toBe(label);
    }
  }),
);

it.effect("returns to English when both the saved and system languages are unsupported", () =>
  Effect.gen(function* () {
    const { applyLanguage, m } = yield* setup(["nl-NL", "zh-Hant"]);
    yield* applyLanguage("tr");
    expect(m(fileMenuLabel)).toBe("Dosya");

    yield* applyLanguage("nl");
    expect(m(fileMenuLabel)).toBe("File");
  }),
);

it.effect("uses English plural rules when the active catalog lacks a message", () =>
  Effect.gen(function* () {
    const { applyLanguage, m } = yield* setup(["fr-FR"]);
    yield* applyLanguage("system");
    expect(m(fileMenuLabel)).toBe("Fichier");
    const count = 0;
    expect(m(msg`${plural({ count }, { one: "One item", other: part`${{ count }} items` })}`)).toBe(
      "0 items",
    );
  }),
);

it.effect.each([
  { latest: "tr", label: "Dosya", notifications: ["Dosya"] },
  { latest: "en", label: "File", notifications: [] },
])(
  "keeps $latest when an earlier catalog finishes loading later",
  ({ latest, label, notifications }) =>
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
        yield* applyLanguage(latest);
        finishCatalog.resolve();
        yield* Fiber.join(earlierRequest);

        expect(m(fileMenuLabel)).toBe(label);
        expect(labels).toEqual(notifications);
      } finally {
        unsubscribe();
        finishCatalog.resolve();
        vi.doUnmock("./translations/fr.json");
      }
    }),
);

it.effect("keeps the active language when a catalog fails and can retry the switch", () =>
  Effect.gen(function* () {
    const { applyLanguage, m, onLocaleChange } = yield* setup(["en-US"]);
    yield* applyLanguage("tr");
    const labels: string[] = [];
    const unsubscribe = onLocaleChange(() => labels.push(m(fileMenuLabel)));
    vi.doMock(import("./translations/es.json"), () => {
      throw new Error("Catalog could not be loaded");
    });

    try {
      expect(Exit.isFailure(yield* Effect.exit(applyLanguage("es")))).toBe(true);
      expect(m(fileMenuLabel)).toBe("Dosya");
      expect(labels).toEqual([]);
    } finally {
      vi.doUnmock("./translations/es.json");
      unsubscribe();
    }

    yield* applyLanguage("es");
    expect(m(fileMenuLabel)).toBe("Archivo");
  }),
);
