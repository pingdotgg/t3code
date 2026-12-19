import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as SettingsDataApiFixtures from "../../services/SettingsDataApi.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { MaintenanceSettings } from "./MaintenanceSettings.ts";
import type { SettingsSectionProps } from "./SettingsSectionProps.ts";

const KEY = "database-storage-notice-dismissed";

const props: SettingsSectionProps = {
  serverSummary: { cwd: "/workspace", environmentId: memoryEnvironmentId, providers: [] },
  environmentId: null,
  projects: [],
};

// The dismissals are read from `window.localStorage` directly, so the test gives it one.
const browserStorage = (seed: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const storage = new Map(Object.entries(seed));
      Reflect.set(globalThis, "window", {
        location: new URL("http://localhost/settings/maintenance"),
        localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => void storage.set(key, value),
          removeItem: (key: string) => void storage.delete(key),
        },
      });
      return storage;
    }),
    () => Effect.sync(() => Reflect.deleteProperty(globalThis, "window")),
  );

const layer = LayersFixtures.makeTestWith(
  { url: "/settings/maintenance" },
  SettingsDataApiFixtures.makeMemory({
    databaseStorage: {
      databaseBytes: 8 * 1024 ** 3,
      reclaimableBytes: 4 * 1024 ** 3,
      incrementalVacuumEnabled: false,
      compactCommand: "t3 doctor --compact",
    },
  }),
);

const notice = Locator.text("t3 doctor --compact");

it.effect("a database notice dismissed in apps/web stays dismissed after the switch", () =>
  Effect.gen(function* () {
    yield* browserStorage({ [KEY]: JSON.stringify([memoryEnvironmentId]) });
    const play = yield* HtmlPlay.make(underI18n(MaintenanceSettings), props);
    yield* play.expect(Locator.text("Diagnostics")).toExist();
    yield* play.expect(notice).toBeAbsent();
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("dismissing the database notice is kept for this environment, as apps/web", () =>
  Effect.gen(function* () {
    const storage = yield* browserStorage({ [KEY]: JSON.stringify(["other-environment"]) });
    const play = yield* HtmlPlay.make(underI18n(MaintenanceSettings), props);
    yield* play.expect(notice).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
    yield* play.expect(notice).toBeAbsent();
    assert.deepStrictEqual(JSON.parse(storage.get(KEY) ?? "null"), [
      "other-environment",
      memoryEnvironmentId,
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
