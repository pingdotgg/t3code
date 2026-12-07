/**
 * The context-agent app's own settings as every settings view open on one app sees them: read
 * whole when the first view opens, then a part at a time after each change the app announces and
 * each command T3 sends.
 *
 * @module provider-context-agent/server/settings/appSettingsFeed
 */
import {
  type ContextAgentAppSettings,
  type ContextAgentAppSettingsError,
  ContextAgentAppSettingsUpdate,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpClient from "effect/http/HttpClient";

import { followEngineChanges } from "../engineEvents.ts";
import { normalizeAppUrl } from "../status.ts";
import {
  type ContextAgentAppSettingsPart,
  contextAgentAppSettingsReaders as readers,
} from "./engineSettings.ts";

/** Long enough to gather the changes one settings change announces. */
const DEBOUNCE = Duration.millis(150);
/** Leaving the settings page and coming back keeps the stream instead of reconnecting. */
const IDLE_TIME_TO_LIVE = Duration.seconds(5);

/**
 * The app's change topics each part is read again on; `all` reads every part. The app announces
 * no change of the conversation, Kagi and image settings or of recall's own switch, so only `all`
 * and T3's own commands read them. An image card's "Always allow" shows when the page is next
 * opened.
 */
const PART_TOPICS: { readonly [Part in ContextAgentAppSettingsPart]: ReadonlySet<string> } = {
  goals: new Set(["kanban", "skillRouter", "improvementModel", "projects"]),
  conversation: new Set(),
  recall: new Set(["projects"]),
  embedding: new Set(["embedding", "downloads"]),
  modelDownloads: new Set(["downloads"]),
  interpretation: new Set(["interpretation"]),
  imports: new Set(["imports"]),
  kagi: new Set(),
  image: new Set(),
};
const ALL_PARTS: ReadonlySet<ContextAgentAppSettingsPart> = new Set(Record.keys(PART_TOPICS));

const partsOnTopic = (topic: string): ReadonlySet<ContextAgentAppSettingsPart> =>
  topic === "all"
    ? ALL_PARTS
    : new Set([...ALL_PARTS].filter((part) => PART_TOPICS[part].has(topic)));

export interface ContextAgentAppSettingsFeedOptions {
  readonly debounce?: Duration.Input;
  readonly idleTimeToLive?: Duration.Input;
}

export interface ContextAgentAppSettingsFeeds {
  /** The app's settings now and after every change, while the subscriber stays. */
  readonly subscribe: (appUrl: string) => Stream.Stream<ContextAgentAppSettingsUpdate>;
  /** Reads a part again for the views open on the app, as after a command changed it. */
  readonly refresh: (appUrl: string, part: ContextAgentAppSettingsPart) => Effect.Effect<void>;
}

interface FollowedApp {
  readonly latest: SubscriptionRef.SubscriptionRef<Option.Option<ContextAgentAppSettingsUpdate>>;
  readonly wake: (parts: ReadonlySet<ContextAgentAppSettingsPart>) => Effect.Effect<void>;
}

const updates = ContextAgentAppSettingsUpdate.cases;

/** The settings with the wanted parts read again; every part when nothing is known yet. */
const readSettings = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  wanted: ReadonlySet<ContextAgentAppSettingsPart>,
  known: Option.Option<ContextAgentAppSettings>,
): Effect.Effect<ContextAgentAppSettings, ContextAgentAppSettingsError> => {
  const part = <Part extends ContextAgentAppSettingsPart>(name: Part) =>
    Option.match(known, {
      onNone: () => readers[name](httpClient, appUrl),
      onSome: (settings) =>
        wanted.has(name) ? readers[name](httpClient, appUrl) : Effect.succeed(settings[name]),
    });
  return Effect.all(
    {
      goals: part("goals"),
      conversation: part("conversation"),
      recall: part("recall"),
      embedding: part("embedding"),
      modelDownloads: part("modelDownloads"),
      interpretation: part("interpretation"),
      imports: part("imports"),
      kagi: part("kagi"),
      image: part("image"),
    },
    { concurrency: "unbounded" },
  );
};

const followApp = Effect.fn("ContextAgentAppSettingsFeeds.followApp")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  debounce: Duration.Input,
): Effect.fn.Return<FollowedApp, never, Scope.Scope> {
  const latest = yield* SubscriptionRef.make(Option.none<ContextAgentAppSettingsUpdate>());
  const pending = yield* Ref.make<ReadonlySet<ContextAgentAppSettingsPart>>(new Set());
  // One pending wake is enough: the read it starts takes every part asked for before it.
  const wakes = yield* Queue.sliding<void>(1);
  const wake = (parts: ReadonlySet<ContextAgentAppSettingsPart>) =>
    parts.size === 0
      ? Effect.void
      : Ref.update(pending, (asked) => new Set([...asked, ...parts])).pipe(
          Effect.andThen(Queue.offer(wakes, undefined)),
          Effect.asVoid,
        );
  const refresh = Effect.gen(function* () {
    yield* Effect.sleep(debounce);
    const wanted = yield* Ref.getAndSet(pending, new Set());
    const current = yield* SubscriptionRef.get(latest);
    const known = Option.flatMap(current, (update) =>
      update._tag === "Available" ? Option.some(update.settings) : Option.none(),
    );
    const next = yield* readSettings(httpClient, appUrl, wanted, known).pipe(
      Effect.match({
        // A refused read says no more than a silent app: nothing can be shown or changed.
        onFailure: () => updates.Unreachable.make({}),
        onSuccess: (settings) => updates.Available.make({ settings }),
      }),
      Effect.asSome,
    );
    if (Equal.equals(current, next)) return;
    yield* SubscriptionRef.set(latest, next);
  });
  yield* Effect.forever(Effect.andThen(Queue.take(wakes), refresh)).pipe(Effect.forkScoped);
  // The stream's `ready` reads every part whenever the app starts or comes back.
  yield* followEngineChanges(httpClient, appUrl, (topic) => wake(partsOnTopic(topic))).pipe(
    Effect.forkScoped,
  );
  // A first read even while the app is not running, to say so.
  yield* wake(ALL_PARTS);
  return { latest, wake };
});

/** Settings feeds shared by every view of one app; each closes when its last view leaves. */
export const makeContextAgentAppSettingsFeeds = Effect.fn("makeContextAgentAppSettingsFeeds")(
  function* (httpClient: HttpClient.HttpClient, options: ContextAgentAppSettingsFeedOptions = {}) {
    const debounce = options.debounce ?? DEBOUNCE;
    const apps = yield* RcMap.make({
      lookup: (appUrl: string) => followApp(httpClient, appUrl, debounce),
      idleTimeToLive: options.idleTimeToLive ?? IDLE_TIME_TO_LIVE,
    });
    return {
      subscribe: (appUrl) =>
        Stream.unwrap(
          Effect.map(RcMap.get(apps, normalizeAppUrl(appUrl)), ({ latest }) =>
            SubscriptionRef.changes(latest).pipe(
              Stream.filter(Option.isSome),
              Stream.map((update) => update.value),
            ),
          ),
        ),
      refresh: (appUrl, part) =>
        Effect.scoped(
          Effect.flatMap(
            RcMap.getOption(apps, normalizeAppUrl(appUrl)),
            Option.match({ onNone: () => Effect.void, onSome: (app) => app.wake(new Set([part])) }),
          ),
        ),
    } satisfies ContextAgentAppSettingsFeeds;
  },
);
