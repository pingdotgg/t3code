import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { AppRoute } from "../src/routes.ts";
import { edited } from "../testkit/ComposerHost.ts";
import type { WrappedOptions } from "../testkit/server/Wrapped.ts";
import {
  OLD_SERVER_MESSAGES,
  OLD_SERVER_RUNS,
  OLD_SERVER_THREAD,
  SHORT_WRAPPED_HISTORY,
  TOO_OLD_TIMELINES,
  WRAPPED_HISTORY,
} from "../testkit/fixtures/Wrapped.ts";
import { type PageStorage, storedLocally } from "../testkit/FakeBrowser.ts";
import { makePlayApp, type PlayHost, PlayServers } from "../testkit/PlayApp.ts";

const wrappedApp = (
  url: string,
  wrapped: WrappedOptions,
  saved: ReadonlyArray<PlayHost> = [],
  storage: PageStorage = {},
) =>
  Layer.mergeAll(
    makePlayApp({ url, primary: { wrapped }, saved, storage }),
    TestGlobalEvents.layer,
  );

/** apps/web's key for Wrapped having been opened on this browser. */
const OPENED_KEY = "t3code:wrapped-2026-opened";
const unopenedDot = Locator.attr("data-wrapped-unopened");

const heading = (name: string | RegExp) => HtmlLocator.role("heading", { name });
const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
// The first day is the viewer's own, so the date depends on the time zone.
const firstSlide = heading(/^28 prompts since /);

it.effect(
  "Wrapped opens from the sidebar, reads the year, and its story plays, pauses and replays to the card",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Wrapped 2026"));
      yield* play.expect(heading("Your year in T3 Code.")).toExist();
      yield* play.expect(Locator.text("Local", { exact: true })).toExist();
      yield* play.click(button("Start"));
      yield* play.expect(firstSlide).toExist();
      // Each slide plays for its time, then the next one shows.
      yield* TestClock.adjust("7 seconds");
      yield* play.expect(heading("Regular")).toExist();
      yield* play.expect(Locator.text("28 prompts this year.", { exact: true })).toExist();

      // Paused, the slide stays.
      yield* play.click(button("Pause"));
      yield* TestClock.adjust("1 minute");
      yield* play.expect(heading("Regular")).toExist();
      yield* play.click(button("Play"));
      yield* play.click(button("Next"));
      yield* play.expect(heading("See you next year.")).toExist();
      yield* play.expect(Locator.text("active days", { exact: true })).toExist();

      yield* play.click(button("Replay"));
      yield* play.expect(firstSlide).toExist();
      yield* play.press("ArrowRight");
      yield* play.expect(heading("Regular")).toExist();
      yield* play.press("ArrowLeft");
      yield* play.expect(firstSlide).toExist();
      yield* play.press("Escape");
      yield* play.expect(firstSlide).toBeAbsent();
    }).pipe(Effect.provide(wrappedApp("/", { history: WRAPPED_HISTORY }))),
);

it.effect("the command palette opens Wrapped", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
    yield* play.click(HtmlLocator.role("option", { name: /Open Wrapped 2026/ }));
    yield* play.expect(heading("Your year in T3 Code.")).toExist();
  }).pipe(Effect.provide(wrappedApp("/", { history: WRAPPED_HISTORY }))),
);

it.effect("/wrapped in the composer opens Wrapped", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.mounted(MountPromptEditor, edited("/wrap"));
    yield* play.click(HtmlLocator.role("option", { name: /\/wrapped/ }));
    yield* play.expect(heading("Your year in T3 Code.")).toExist();
  }).pipe(Effect.provide(wrappedApp("/", { history: WRAPPED_HISTORY }))),
);

it.effect("a year with too few prompts says so instead of starting", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(button("Start"));
    yield* play.expect(heading("Not enough prompts.")).toExist();
    yield* play.expect(button("Start")).toBeAbsent();
  }).pipe(Effect.provide(wrappedApp("/wrapped", { history: SHORT_WRAPPED_HISTORY }))),
);

it.effect(
  "a machine too old to tell its year asks for an update, and the story starts with the rest",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.text("Build box · update T3 Code there", { exact: true }))
        .toExist();
      yield* play.click(button("Start"));
      yield* play.expect(firstSlide).toExist();
    }).pipe(
      Effect.provide(
        wrappedApp("/wrapped", { history: WRAPPED_HISTORY }, [
          {
            environmentId: EnvironmentId.make("build-box"),
            label: "Build box",
            wrapped: { history: "outdated" },
            threads: { timelines: TOO_OLD_TIMELINES },
          },
        ]),
      ),
    ),
);

const slowBox = Deferred.makeUnsafe<void>();

it.effect("Start waits for a machine still being read, and Start anyway plays without it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Slow box · reading…", { exact: true })).toExist();
    yield* play.expect(button("Reading your year…")).toBeDisabled();
    // Past the start page's patience the ready machines can start on their own.
    yield* TestClock.adjust("5 seconds");
    yield* play.expect(button("Reading your year…")).toBeDisabled();
    // Enter waits for every machine too.
    yield* play.press("Enter");
    yield* play.expectIgnored();
    yield* play.click(button("Start anyway"));
    yield* play.expect(firstSlide).toExist();
  }).pipe(
    Effect.provide(
      wrappedApp("/wrapped", { history: WRAPPED_HISTORY }, [
        {
          environmentId: EnvironmentId.make("slow-box"),
          label: "Slow box",
          wrapped: { history: WRAPPED_HISTORY, held: Deferred.await(slowBox) },
        },
      ]),
    ),
  ),
);

it.effect("a dot marks Wrapped in the sidebar until it is opened, and stays gone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // The sidebar's threads are from this year, so Wrapped has something to tell.
    yield* play.expect(Locator.inside(button("Wrapped 2026"), unopenedDot)).toExist();
    yield* play.click(button("Wrapped 2026"));
    yield* play.expect(heading("Your year in T3 Code.")).toExist();
    yield* play.press("Escape");
    yield* play.expect(heading("Your year in T3 Code.")).toBeAbsent();
    yield* play.expect(button("Wrapped 2026")).toExist();
    yield* play.expect(unopenedDot).toBeAbsent();
    assert.strictEqual((yield* storedLocally).local?.[OPENED_KEY], "true");
  }).pipe(Effect.provide(wrappedApp("/", { history: WRAPPED_HISTORY }))),
);

it.effect("Wrapped opened in apps/web shows no dot", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(button("Wrapped 2026")).toExist();
    yield* play.expect(unopenedDot).toBeAbsent();
  }).pipe(
    Effect.provide(
      wrappedApp("/", { history: WRAPPED_HISTORY }, [], { local: { [OPENED_KEY]: "true" } }),
    ),
  ),
);

it.effect("Pause keeps the slide's place, and Play plays only what was left of it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(button("Start"));
    yield* play.expect(firstSlide).toExist();
    yield* TestClock.adjust("5 seconds");
    yield* play.click(button("Pause"));
    yield* TestClock.adjust("1 minute");
    yield* play.click(button("Play"));
    // The first slide plays for 7 seconds, and 5 of them had played.
    yield* TestClock.adjust("2 seconds");
    yield* play.expect(heading("Regular")).toExist();
  }).pipe(Effect.provide(wrappedApp("/wrapped", { history: WRAPPED_HISTORY }))),
);

it.effect("the dot reads every machine's threads, also those the sidebar's filter hides", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.inside(button("Wrapped 2026"), unopenedDot)).toExist();
  }).pipe(
    Effect.provide(
      wrappedApp(
        "/",
        { history: WRAPPED_HISTORY },
        [
          {
            environmentId: EnvironmentId.make("build-box"),
            label: "Build box",
            shell: { threads: [] },
          },
        ],
        // apps/web's sidebar filter, set to show only Build box, which has no threads.
        {
          local: {
            "t3code:ui-state:v1": JSON.stringify({ sidebarExcludedEnvironmentIds: ["local"] }),
          },
        },
      ),
    ),
  ),
);

/** apps/web's per-query cache as this browser keeps it, keyed as client-runtime's store is. */
const queryCache = (records: Map<string, string>) =>
  Layer.succeed(EnvironmentQueryStore, {
    load: Effect.fn("EnvironmentQueryStore.load")((environmentId: EnvironmentId, key: string) =>
      Effect.sync(() => Option.fromUndefinedOr(records.get(`${environmentId} ${key}`))),
    ),
    save: Effect.fn("EnvironmentQueryStore.save")(
      (environmentId: EnvironmentId, key: string, payload: string) =>
        Effect.sync(() => void records.set(`${environmentId} ${key}`, payload)),
    ),
  });

const decodeSavedYear = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ fromThreads: Schema.optional(Schema.Number) })),
);

/** apps/web's key for a machine's year: its wrapped-history query's label and empty input. */
const SAVED_YEAR_KEY = JSON.stringify(["environment-data:server:wrapped-history", {}]);

it.effect("a machine that is offline now counts with the year this device saved of it", () => {
  const records = new Map([[`build-box ${SAVED_YEAR_KEY}`, JSON.stringify(WRAPPED_HISTORY)]]);
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Build box", { exact: true })).toExist();
    yield* play.click(button("Start"));
    yield* play.expect(firstSlide).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/wrapped",
          primary: { wrapped: {} },
          saved: [
            {
              environmentId: EnvironmentId.make("build-box"),
              label: "Build box",
              transport: (host) => {
                host.endpointBehavior().failSocketOpen = true;
              },
            },
          ],
        }).pipe(Layer.provide(queryCache(records))),
        queryCache(records),
        TestGlobalEvents.layer,
      ),
    ),
  );
});

it.effect("a server from before Wrapped tells its year from its threads, and it is saved", () => {
  const records = new Map<string, string>();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Local", { exact: true })).toExist();
    yield* play.click(button("Start"));
    yield* play.expect(heading(/^24 prompts since /)).toExist();
    // Saved as apps/web saves it, marked as read from threads so a newer server reads it again.
    const stored = yield* decodeSavedYear(records.get(`local ${SAVED_YEAR_KEY}`));
    assert.strictEqual(stored.fromThreads, 1);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/wrapped",
          primary: {
            wrapped: { history: "outdated" },
            shell: { threads: [OLD_SERVER_THREAD] },
            threads: {
              timelines: {
                [OLD_SERVER_THREAD.id]: {
                  projection: { runs: OLD_SERVER_RUNS, messages: OLD_SERVER_MESSAGES },
                },
              },
            },
          },
        }).pipe(Layer.provide(queryCache(records))),
        queryCache(records),
        TestGlobalEvents.layer,
      ),
    ),
  );
});

it.effect("Reconnect tries a machine that is offline again, and its year counts", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // Past the first retries, the machine counts as offline.
    yield* TestClock.adjust("20 seconds");
    yield* play.expect(Locator.text("Build box · offline", { exact: true })).toExist();
    (yield* PlayServers)
      .get(EnvironmentId.make("build-box"))
      .host.endpointBehavior().failSocketOpen = false;
    yield* play.click(button("Reconnect"));
    yield* play.expect(Locator.text("Build box", { exact: true })).toExist();
    yield* play.click(button("Start"));
    yield* play.expect(heading(/^56 prompts since /)).toExist();
  }).pipe(
    Effect.provide(
      wrappedApp("/wrapped", { history: WRAPPED_HISTORY }, [
        {
          environmentId: EnvironmentId.make("build-box"),
          label: "Build box",
          wrapped: { history: { ...WRAPPED_HISTORY, threads: ["thread-build-box"] } },
          transport: (host) => {
            host.endpointBehavior().failSocketOpen = true;
          },
        },
      ]),
    ),
  ),
);

it.effect(
  "a machine on the T3 Connect account is offered on the start page, and Connect adds its year",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Connect"));
      yield* play.expect(button("Connect")).toBeAbsent();
      yield* play.expect(Locator.text("Build box", { exact: true })).toExist();
      yield* play.click(button("Start"));
      yield* play.expect(heading(/^56 prompts since /)).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/wrapped",
            connectAccountId: "account-1",
            primary: { wrapped: { history: WRAPPED_HISTORY } },
            saved: [
              {
                environmentId: EnvironmentId.make("build-box"),
                label: "Build box",
                via: "account",
                wrapped: { history: { ...WRAPPED_HISTORY, threads: ["thread-build-box"] } },
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
