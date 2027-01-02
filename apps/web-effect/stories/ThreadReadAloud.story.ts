import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "../src/components/App.ts";
import { loadLocale } from "../src/i18n/messages.ts";
import { AppRoute } from "../src/routes.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import type { PlayAppOptions } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
const readAloud = HtmlLocator.role("button", { name: "Read aloud" });
const player = HtmlLocator.role("toolbar", { name: "Read aloud" });

const appWith = (options: Pick<PlayAppOptions, "systemVoices"> = {}) =>
  threadApp({
    url: `/local/${THREAD}`,
    ...options,
    primary: {
      shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
      threads: {
        timelines: {
          [THREAD]: {
            projection: { ...clampTurn, runs: [Turns.run("run-1", 1, "completed", "msg-user")] },
          },
        },
      },
    },
  });

/** Chooses the system voices in the client settings, as Settings → Read aloud does. */
const useSystemVoices = (patch: { speed?: number; language?: string } = {}) =>
  Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (api) =>
    api.updateClientSettings({
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "system",
        ...(patch.speed === undefined ? {} : { speed: patch.speed }),
      },
      ...(patch.language === undefined ? {} : { language: patch.language }),
    }),
  );

it.effect("reading a reply shows the player, which pauses, resumes and stops it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Added clamp to src/math.ts.", { exact: false })).toExist();
    // Off by default: replies offer no button until a speech provider is chosen.
    yield* play.expect(readAloud).toHaveCount(0);
    yield* useSystemVoices();

    yield* play.click(readAloud);
    yield* play.expect(player).toExist();
    yield* play.expect(Locator.text("Reading aloud", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Pause reading" }));
    yield* play.expect(Locator.text("Paused", { exact: false })).toExist();
    yield* play.click(
      Locator.inside(player, HtmlLocator.role("button", { name: "Resume reading" })),
    );
    yield* play.expect(Locator.text("Reading aloud", { exact: false })).toExist();
    yield* play.click(Locator.inside(player, HtmlLocator.role("button", { name: "Stop reading" })));
    yield* play.expect(player).toHaveCount(0);
  }).pipe(Effect.provide(appWith())),
);

it.effect("a reply this browser cannot read says why", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* useSystemVoices();
    yield* play.click(readAloud);
    yield* play.expect(Locator.text("Could not read aloud", { exact: false })).toExist();
    yield* play
      .expect(Locator.text("System voices are not available in this browser.", { exact: false }))
      .toExist();
    yield* play.expect(player).toHaveCount(0);
  }).pipe(Effect.provide(appWith({ systemVoices: "none" }))),
);

it.effect(
  "the player's speeds use the app language's decimal separator, as apps/web [#50025]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      // The catalog is a lazy chunk; load it here so the switch does not race the import.
      yield* loadLocale("de");
      yield* useSystemVoices({ speed: 1.25, language: "de" });
      const vorlesen = HtmlLocator.role("button", { name: "Vorlesen" });
      yield* play.expect(vorlesen).toExist();
      yield* play.click(vorlesen);
      yield* play.expect(Locator.text("1,25×")).toExist();
    }).pipe(Effect.provide(appWith())),
);
