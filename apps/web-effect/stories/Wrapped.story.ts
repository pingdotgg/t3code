import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { usageSummaryPersistence } from "@t3tools/client-runtime/state/server";
import { wrappedUsageInput, wrappedUsageSince } from "@t3tools/client-runtime/state/wrapped";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { UsageSummary } from "@t3tools/contracts/usage";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as TestMediaQueries from "effect/ui/html/testing/TestMediaQueries";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { MeasureWrappedCanvas } from "../src/components/WrappedView.ts";
import {
  PaintWrappedLaps,
  PaintWrappedThread,
  PointWrappedArt,
} from "../src/components/wrapped/wrappedArt.ts";
import { slidesOf } from "@t3tools/client-runtime/state/wrapped-slides";
import { buildWrappedReport } from "@t3tools/shared/wrappedReport";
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
  WRAPPED_AWAY_HISTORY,
  WRAPPED_AWAY_THREADS,
  WRAPPED_HISTORY,
  WRAPPED_POINTED_HISTORY,
  WRAPPED_SPEND_HISTORY,
  WRAPPED_USAGE_SCANNING,
  WRAPPED_USAGE_SUMMARY,
} from "../testkit/fixtures/Wrapped.ts";
import { type PageStorage, storedLocally } from "../testkit/FakeBrowser.ts";
import {
  makePlayApp,
  type PlayHost,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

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
      yield* play.expect(heading("You’re the Regular")).toExist();
      yield* play.expect(Locator.text("28 prompts this year.", { exact: true })).toExist();

      // Paused, the slide stays.
      yield* play.click(button("Pause"));
      yield* TestClock.adjust("1 minute");
      yield* play.expect(heading("You’re the Regular")).toExist();
      yield* play.click(button("Play"));
      yield* play.click(button("Next"));
      yield* play.expect(heading("See you next year.")).toExist();
      yield* play.expect(Locator.text("active days", { exact: true })).toExist();

      yield* play.click(button("Replay"));
      yield* play.expect(firstSlide).toExist();
      yield* play.press("ArrowRight");
      yield* play.expect(heading("You’re the Regular")).toExist();
      yield* play.press("ArrowLeft");
      yield* play.expect(firstSlide).toExist();
      // As apps/web, a held Space or Escape and a Shift-modified one leave the story playing.
      yield* play.press(" ", { repeat: true });
      yield* play.press(" ", { shift: true });
      yield* play.expectIgnored();
      yield* play.press("Escape", { repeat: true });
      yield* play.press("Escape", { shift: true });
      yield* play.expectIgnored();
      yield* play.expect(button("Pause")).toExist();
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
    yield* play.expect(heading("You’re the Regular")).toExist();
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
  Schema.fromJsonString(
    Schema.Struct({
      fromThreads: Schema.optional(Schema.Number),
      namesRetired: Schema.optional(Schema.Number),
    }),
  ),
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

it.effect(
  "a year read from threads before retired providers' models had a name is read again, as apps/web",
  () => {
    const records = new Map([
      [`local ${SAVED_YEAR_KEY}`, JSON.stringify({ ...WRAPPED_HISTORY, fromThreads: 1 })],
    ]);
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Local", { exact: true })).toExist();
      yield* play.click(button("Start"));
      // The threads' 24 prompts, not the 28 saved.
      yield* play.expect(heading(/^24 prompts since /)).toExist();
      const stored = yield* decodeSavedYear(records.get(`local ${SAVED_YEAR_KEY}`));
      assert.strictEqual(stored.namesRetired, 1);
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
  },
);

it.effect("a saved year still counts when reading it again fails, as apps/web", () => {
  // Saved before retired providers' models had a name, so it is read again.
  const records = new Map([[`local ${SAVED_YEAR_KEY}`, JSON.stringify(WRAPPED_HISTORY)]]);
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Local", { exact: true })).toExist();
    yield* play.click(button("Start"));
    yield* play.expect(firstSlide).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({ url: "/wrapped", primary: { wrapped: { history: "failing" } } }).pipe(
          Layer.provide(queryCache(records)),
        ),
        queryCache(records),
        TestGlobalEvents.layer,
      ),
    ),
  );
});

/** WRAPPED_SPEND_HISTORY as a finished server saved it before spend came by quarter hour. */
const spendSince = WRAPPED_SPEND_HISTORY.spend!.since;
const SAVED_UTC_DAYS_YEAR = {
  ...WRAPPED_SPEND_HISTORY,
  namesRetired: 1,
  countsPaths: 1,
  spend: { ...WRAPPED_SPEND_HISTORY.spend!, byDay: [[0, spendSince, 30]] },
} satisfies WrappedHistory;

/** A Spend slide that only reads T3 Code's own spend. */
const toSpendSlide = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.click(button("Don't allow"));
  yield* play.click(button("Start"));
  yield* play.expect(firstSlide).toExist();
  yield* play.press("ArrowRight");
  return play;
});

const savedSpendApp = (history: WrappedHistory) => {
  const records = new Map([[`local ${SAVED_YEAR_KEY}`, JSON.stringify(SAVED_UTC_DAYS_YEAR)]]);
  return Layer.mergeAll(
    makePlayApp({
      url: "/wrapped",
      primary: { wrapped: { history }, usage: { summary: WRAPPED_USAGE_SUMMARY } },
    }).pipe(Layer.provide(queryCache(records))),
    queryCache(records),
    TestGlobalEvents.layer,
  );
};

it.effect(
  "a finished year saved with only UTC days is read again, for the viewer's own peak day, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* toSpendSlide;
      yield* play.expect(heading(/^You ran at least \$45 worth of agents in T3 Code\.$/)).toExist();
    }).pipe(
      Effect.provide(
        savedSpendApp({
          ...SAVED_UTC_DAYS_YEAR,
          spend: {
            since: spendSince,
            items: [{ t: 0, m: 0, d: "claudeAgent", usd: 45 }],
            byDay: [[0, spendSince, 45]],
            byQuarterHour: [[0, spendSince + 3_600_000, 45]],
          },
        }),
      ),
    ),
);

it.effect("a server that answers without spend leaves the saved year's spend, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* toSpendSlide;
    yield* play.expect(heading(/^You ran at least \$30 worth of agents in T3 Code\.$/)).toExist();
  }).pipe(Effect.provide(savedSpendApp({ ...WRAPPED_HISTORY, namesRetired: 1, countsPaths: 1 }))),
);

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

const card = HtmlLocator.role("img", { name: "T3 Code Wrapped 2026 share card" });
// An image's parts are not in the accessibility tree, so its art is found by its label.
const cardArt = Locator.attr("aria-label", "T3 Code Wrapped 2026 share card");
/** The share card's dark and light backgrounds, from client-runtime's share card scene. */
const darkFrame = Locator.attr("fill", "#07080B");
const lightFrame = Locator.attr("fill", "#F4F2EC");

const toFinale = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.click(button("Start"));
  yield* play.expect(firstSlide).toExist();
  yield* play.press("ArrowRight");
  yield* play.press("ArrowRight");
  yield* play.expect(heading("See you next year.")).toExist();
  return play;
});

it.effect("the finale's share card starts in the app's theme and switches frame", () =>
  Effect.gen(function* () {
    const play = yield* toFinale;
    yield* play.expect(card).toExist();
    // The app is in its light theme.
    yield* play.expect(button("Light")).toHaveAttribute("aria-pressed", "true");
    yield* play.expect(Locator.inside(cardArt, lightFrame)).toExist();
    yield* play.click(button("Dark"));
    yield* play.expect(button("Dark")).toHaveAttribute("aria-pressed", "true");
    yield* play.expect(button("Light")).toHaveAttribute("aria-pressed", "false");
    yield* play.expect(Locator.inside(cardArt, darkFrame)).toExist();
    yield* play.expect(Locator.inside(cardArt, lightFrame)).toBeAbsent();
  }).pipe(Effect.provide(wrappedApp("/wrapped", { history: WRAPPED_HISTORY }))),
);

it.effect("a share card that could not be saved says so on its button, then reads Save again", () =>
  Effect.gen(function* () {
    const play = yield* toFinale;
    // The test host has no canvas, so the PNG cannot be drawn.
    yield* play.click(button("Save PNG"));
    yield* play.expect(button("Save PNG")).toHaveText("Failed");
    yield* TestClock.adjust("2 seconds");
    yield* play.expect(button("Save PNG")).toHaveText("Save PNG");
  }).pipe(Effect.provide(wrappedApp("/wrapped", { history: WRAPPED_HISTORY }))),
);

it.effect(
  "on a phone the card's controls hold Back and Replay, and the transport steps aside",
  () =>
    Effect.gen(function* () {
      const play = yield* toFinale;
      yield* play.mounted(MeasureWrappedCanvas, { w: 390, h: 844 });
      yield* play.expect(button("Previous")).toExist();
      yield* play.expect(button("Next")).toBeAbsent();
      yield* play.click(button("Previous"));
      yield* play.expect(heading("You’re the Regular")).toExist();
    }).pipe(Effect.provide(wrappedApp("/wrapped", { history: WRAPPED_HISTORY }))),
);

const touch = (x: number) => ({
  button: 0,
  x,
  y: 400,
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  pointerId: 1,
  pointerType: "touch",
});
const canvas = Locator.attr("data-tone");
const curtain = Locator.attr("data-wrapped-curtain");

it.effect("a swipe moves between slides behind a curtain that wipes off", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(button("Start"));
    yield* play.expect(firstSlide).toExist();
    yield* play.fire(canvas, "pointerdown", touch(600));
    yield* play.fire(canvas, "pointerup", touch(400));
    yield* play.expect(heading("You’re the Regular")).toExist();
    yield* play.expect(Locator.attr("data-wrapped-curtain", "next")).toExist();
    yield* TestClock.adjust("500 millis");
    yield* play.expect(curtain).toBeAbsent();
    // A short move is a tap, not a swipe.
    yield* play.fire(canvas, "pointerdown", touch(400));
    yield* play.fire(canvas, "pointerup", touch(380));
    yield* play.expect(heading("You’re the Regular")).toExist();
    yield* play.fire(canvas, "pointerdown", touch(400));
    yield* play.fire(canvas, "pointerup", touch(600));
    yield* play.expect(firstSlide).toExist();
  }).pipe(Effect.provide(wrappedApp("/wrapped", { history: WRAPPED_HISTORY }))),
);

it.effect(
  "with reduced motion the story starts paused and moves without a curtain, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set("(prefers-reduced-motion: reduce)", true);
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Start"));
      yield* play.expect(firstSlide).toExist();
      yield* play.expect(button("Play")).toExist();
      yield* TestClock.adjust("1 minute");
      yield* play.expect(firstSlide).toExist();
      yield* play.click(button("Next"));
      yield* play.expect(heading("You’re the Regular")).toExist();
      yield* play.expect(curtain).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.merge(wrappedApp("/wrapped", { history: WRAPPED_HISTORY }), TestMediaQueries.layer),
      ),
    ),
);

it.effect(
  "on the hosted app with no machine yet, Connect all adds the account's machines and their years",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(button("Start")).toBeAbsent();
      yield* play.click(button("Connect all"));
      yield* play.expect(Locator.text("Build box", { exact: true })).toExist();
      yield* play.expect(Locator.text("Studio", { exact: true })).toExist();
      yield* play.expect(button("Connect all")).toBeAbsent();
      yield* play.click(button("Start"));
      yield* play.expect(heading(/^56 prompts since /)).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/wrapped",
            hosted: true,
            connectAccountId: "account-1",
            saved: [
              {
                environmentId: EnvironmentId.make("build-box"),
                label: "Build box",
                via: "account",
                wrapped: { history: WRAPPED_HISTORY },
              },
              {
                environmentId: EnvironmentId.make("studio"),
                label: "Studio",
                via: "account",
                wrapped: { history: { ...WRAPPED_HISTORY, threads: ["thread-studio"] } },
              },
            ],
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

/** A machine with $30 of Claude in T3 Code, whose usage scan finds `summary`. */
const spendApp = (summary: UsageSummary, codexAccess?: "allowed") =>
  Layer.mergeAll(
    makePlayApp({
      url: "/wrapped",
      primary: {
        wrapped: { history: WRAPPED_SPEND_HISTORY },
        usage: { summary },
        ...(codexAccess === undefined
          ? {}
          : {
              serverConfig: {
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  providerInstances: {
                    [ProviderInstanceId.make("codex")]: {
                      driver: ProviderDriverKind.make("codex"),
                      usageAccess: codexAccess,
                    },
                  },
                },
              },
            }),
      },
    }),
    TestGlobalEvents.layer,
  );

const usageQuestion = Locator.text("Show agent usage?", { exact: false });

it.effect(
  "Wrapped asks which agents' usage it may read, and the Machines slide counts every tool once allowed, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(usageQuestion).toExist();
      yield* play.click(button("Allow"));
      yield* play.expect(usageQuestion).toBeAbsent();
      yield* play.click(button("Start"));
      yield* play.expect(firstSlide).toExist();
      yield* play.press("ArrowRight");
      yield* play.expect(heading(/^You ran at least \$30 worth of agents in T3 Code\.$/)).toExist();
      // Each slide says a second line under its headline.
      yield* play.expect(Locator.text(/ at API prices\. /)).toExist();
      yield* play.press("ArrowRight");
      yield* play.expect(heading("All your tools came to $60. 50% was in T3 Code.")).toExist();
      yield* play
        .expect(Locator.text(/^You spent \$\d+ in T3 Code in the last 30 days\.$/))
        .toExist();
    }).pipe(Effect.provide(spendApp(WRAPPED_USAGE_SUMMARY))),
);

it.effect("an agent whose usage may not be read leaves the Machines slide at a lower bound", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(button("Don't allow"));
    yield* play.expect(usageQuestion).toBeAbsent();
    yield* play.click(button("Start"));
    yield* play.press("ArrowRight");
    yield* play.press("ArrowRight");
    yield* play.expect(heading("Your tools came to at least $60.")).toExist();
  }).pipe(Effect.provide(spendApp(WRAPPED_USAGE_SUMMARY))),
);

it.effect("Start waits up to 8 seconds for a first scan of every agent's usage, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Local · reading…", { exact: true })).toExist();
    yield* play.expect(button("Reading your year…")).toBeDisabled();
    yield* TestClock.adjust("7 seconds");
    yield* play.expect(button("Start anyway")).toBeAbsent();
    yield* TestClock.adjust("1 second");
    yield* play.click(button("Start anyway"));
    yield* play.expect(firstSlide).toExist();
    yield* play.press("ArrowRight");
    yield* play.expect(heading(/^You ran at least \$30 worth/)).toExist();
    // Half a scan would make T3 Code's share look too large, so there is no Machines slide.
    yield* play.press("ArrowRight");
    yield* play.expect(heading("You’re the Regular")).toExist();
  }).pipe(Effect.provide(spendApp(WRAPPED_USAGE_SCANNING, "allowed"))),
);

it.effect(
  "a pointer on a thread in the away slide shows its title, read when the story started, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Start"));
      yield* play.expect(heading(/^42 prompts since /)).toExist();
      const report = buildWrappedReport(
        [WRAPPED_AWAY_HISTORY],
        new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      );
      for (let index = 0; index < slidesOf(report).indexOf("away"); index += 1) {
        yield* play.press("ArrowRight");
      }
      yield* play.expect(heading(/^Your agents did .+ hours of work without you\.$/)).toExist();
      const pointed = Locator.attr("data-wrapped-pointed");
      yield* play.mounted(PointWrappedArt, { share: 0.5, threadId: "thread-away" });
      yield* play.expect(pointed).toHaveText("Fix the flaky test");
      // Between the runs the pointer reads the moment, and how many agents worked then.
      yield* play.mounted(PointWrappedArt, { share: 0.5, threadId: null });
      yield* play.expect(pointed).toHaveText(/, 2 agents$/);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/wrapped",
            primary: {
              wrapped: { history: WRAPPED_AWAY_HISTORY },
              shell: { threads: WRAPPED_AWAY_THREADS },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a pointer on the longest thread shows that day's prompts and the thread's title, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Start"));
      yield* play.expect(heading(/^42 prompts since /)).toExist();
      const report = buildWrappedReport(
        [WRAPPED_AWAY_HISTORY],
        new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      );
      for (let index = 0; index < slidesOf(report).indexOf("longestThread"); index += 1) {
        yield* play.press("ArrowRight");
      }
      yield* play.expect(heading(/^One thread\. /)).toExist();
      yield* play.mounted(PaintWrappedThread, { day: 0, x: 120, y: 200, thick: 24, w: 900 });
      const pointed = Locator.attr("data-wrapped-pointed");
      yield* play.expect(pointed).toHaveText(/^\d+prompts? on .+Port the importer$/);
      yield* play.mounted(PaintWrappedThread, null);
      yield* play.expect(pointed).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/wrapped",
            primary: {
              wrapped: { history: WRAPPED_AWAY_HISTORY },
              shell: { threads: WRAPPED_AWAY_THREADS },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("a pointer on a thread in the workday clock shows its hours and title, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(button("Start"));
    yield* play.expect(heading(/^42 prompts since /)).toExist();
    const report = buildWrappedReport(
      [WRAPPED_AWAY_HISTORY],
      new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    );
    for (let index = 0; index < slidesOf(report).indexOf("workday"); index += 1) {
      yield* play.press("ArrowRight");
    }
    yield* play.expect(heading(/^Your agents worked .+ hours in one day\.$/)).toExist();
    // The second longest thread's part of the first lap.
    yield* play.mounted(PaintWrappedLaps, { thread: 1, lap: 0, from: 0.5, to: 0.9 });
    yield* play
      .expect(Locator.attr("data-wrapped-pointed"))
      .toHaveText(/hours?Fix the flaky test$/);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/wrapped",
          primary: {
            wrapped: { history: WRAPPED_AWAY_HISTORY },
            shell: { threads: WRAPPED_AWAY_THREADS },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

const mouse = {
  button: 0,
  x: 400,
  y: 400,
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  pointerId: 1,
  pointerType: "mouse",
};

/** Plays the pointed year up to `slide`. */
const toPointedSlide = Effect.fn("toPointedSlide")(function* (
  slide: "launches" | "handoffs" | "agents",
) {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.click(button("Start"));
  yield* play.expect(button("Pause")).toExist();
  const report = buildWrappedReport(
    [WRAPPED_POINTED_HISTORY],
    new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  );
  for (let index = 0; index < slidesOf(report).indexOf(slide); index += 1) {
    yield* play.press("ArrowRight");
  }
  yield* play.expect(Locator.attr("data-wrapped-art", slide)).toExist();
  return play;
});

const pointedApp = wrappedApp("/wrapped", { history: WRAPPED_POINTED_HISTORY });
const row = (index: number) => Locator.attr("data-wrapped-row", String(index));

it.effect("a pointer on a launch shows when the model was first tried, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* toPointedSlide("launches");
    const tried = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(Date.parse("2026-09-22T16:30:00.000Z"));
    yield* play.expect(Locator.inside(row(0), Locator.text("under an hour"))).toExist();
    yield* play.fire(row(0), "pointerenter", mouse);
    yield* play.expect(Locator.inside(row(0), Locator.text(tried, { exact: true }))).toExist();
    yield* play.expect(Locator.inside(row(0), Locator.text("under an hour"))).toBeAbsent();
    yield* play.fire(Locator.attr("data-wrapped-art", "launches"), "pointerleave", mouse);
    yield* play.expect(Locator.inside(row(0), Locator.text("under an hour"))).toExist();
  }).pipe(Effect.provide(pointedApp)),
);

it.effect("a pointer on a handoff band says who gave whom how many tasks, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* toPointedSlide("handoffs");
    const band = Locator.attr("data-thread", "Opus 5.5>Fable 5.2");
    const said = Locator.text("Opus 5.5 gave Fable 5.2 10 tasks.", { exact: true });
    yield* play.expect(said).toBeAbsent();
    yield* play.fire(band, "pointerenter", mouse);
    yield* play.expect(said).toExist();
    yield* play.fire(band, "pointerleave", mouse);
    yield* play.expect(said).toBeAbsent();
  }).pipe(Effect.provide(pointedApp)),
);

it.effect("a pointer on an agent's run shows its start, end and minutes, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* toPointedSlide("agents");
    const pointed = Locator.attr("data-wrapped-pointed");
    yield* play.expect(pointed).toBeAbsent();
    // The runs are in the order they started; the third ran from 10:10 to 10:30.
    yield* play.fire(row(2), "pointerenter", mouse);
    yield* play.expect(pointed).toHaveText(/ to .+, 20 min$/);
    yield* play.fire(Locator.attr("data-wrapped-art", "agents"), "pointerleave", mouse);
    yield* play.expect(pointed).toBeAbsent();
  }).pipe(Effect.provide(pointedApp)),
);

it.effect("a failed usage access save says so, as apps/web, and asks again", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(usageQuestion).toExist();
    (yield* PlayServers).get(PRIMARY_ENVIRONMENT_ID).settings.failWrites(1);
    yield* play.click(button("Allow"));
    yield* play.expect(Locator.text("Could not save usage access", { exact: true })).toExist();
    yield* play.expect(usageQuestion).toExist();
  }).pipe(Effect.provide(spendApp(WRAPPED_USAGE_SUMMARY))),
);

it.effect(
  "a machine that is offline now counts with the usage this device saved of it, as apps/web",
  () => {
    const records = new Map([
      [`build-box ${SAVED_YEAR_KEY}`, JSON.stringify(WRAPPED_SPEND_HISTORY)],
    ]);
    const report = buildWrappedReport(
      [WRAPPED_SPEND_HISTORY],
      new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    );
    // apps/web's key for a usage summary: its query's label and the read's input.
    const usageKey = JSON.stringify([
      "environment-data:server:usage-summary",
      wrappedUsageInput(wrappedUsageSince(report, [WRAPPED_SPEND_HISTORY])!),
    ]);
    return Effect.gen(function* () {
      yield* usageSummaryPersistence.save(
        EnvironmentId.make("build-box"),
        usageKey,
        WRAPPED_USAGE_SUMMARY,
      );
      assert.isTrue(records.has(`build-box ${usageKey}`));
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Build box", { exact: true })).toExist();
      // This machine's own agents are asked about; the offline one's were answered before.
      yield* play.click(button("Allow"));
      yield* play.click(button("Start"));
      yield* play.expect(firstSlide).toExist();
      yield* play.press("ArrowRight");
      yield* play.press("ArrowRight");
      yield* play.expect(heading("Your tools came to at least $60.")).toExist();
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
  },
);
