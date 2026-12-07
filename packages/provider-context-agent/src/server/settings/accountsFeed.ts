/**
 * The context-agent app's accounts as every settings view open on one app sees them: read when the
 * first view opens, and again after each change the app announces and each command T3 sends.
 *
 * @module provider-context-agent/server/settings/accountsFeed
 */
import { ContextAgentAccountsUpdate } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpClient from "effect/http/HttpClient";

import { followEngineModelChanges } from "../engineEvents.ts";
import { normalizeAppUrl } from "../status.ts";
import { readContextAgentAccounts } from "./engineAccounts.ts";

/** Long enough to gather the changes one account change announces. */
const DEBOUNCE = Duration.millis(150);
/** Leaving the settings page and coming back keeps the stream instead of reconnecting. */
const IDLE_TIME_TO_LIVE = Duration.seconds(5);

export interface ContextAgentAccountsFeedOptions {
  readonly debounce?: Duration.Input;
  readonly idleTimeToLive?: Duration.Input;
}

export interface ContextAgentAccountsFeeds {
  /** The app's accounts now and after every change, while the subscriber stays. */
  readonly subscribe: (appUrl: string) => Stream.Stream<ContextAgentAccountsUpdate>;
  /** Reads the app's accounts again for the views open on it, as after a command changed them. */
  readonly refresh: (appUrl: string) => Effect.Effect<void>;
}

interface FollowedApp {
  readonly latest: SubscriptionRef.SubscriptionRef<Option.Option<ContextAgentAccountsUpdate>>;
  readonly wake: Effect.Effect<void>;
}

const updates = ContextAgentAccountsUpdate.cases;

const followApp = Effect.fn("ContextAgentAccountsFeeds.followApp")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  debounce: Duration.Input,
): Effect.fn.Return<FollowedApp, never, Scope.Scope> {
  const latest = yield* SubscriptionRef.make(Option.none<ContextAgentAccountsUpdate>());
  // One pending wake is enough: the read it starts sees every change before it.
  const wakes = yield* Queue.sliding<void>(1);
  const wake = Effect.asVoid(Queue.offer(wakes, undefined));
  const refresh = Effect.gen(function* () {
    yield* Effect.sleep(debounce);
    const next = yield* readContextAgentAccounts(httpClient, appUrl).pipe(
      Effect.match({
        // A refused list says no more than a silent app: nothing can be shown or changed.
        onFailure: () => updates.Unreachable.make({}),
        onSuccess: (accounts) => updates.Available.make({ accounts }),
      }),
      Effect.asSome,
    );
    if (Equal.equals(yield* SubscriptionRef.get(latest), next)) return;
    yield* SubscriptionRef.set(latest, next);
  });
  yield* Effect.forever(Effect.andThen(Queue.take(wakes), refresh)).pipe(Effect.forkScoped);
  // The stream's `ready` reads again whenever the app starts or comes back.
  yield* followEngineModelChanges(httpClient, appUrl, wake).pipe(Effect.forkScoped);
  // A first read even while the app is not running, to say so.
  yield* wake;
  return { latest, wake };
});

/** Account feeds shared by every view of one app; each closes when its last view leaves. */
export const makeContextAgentAccountsFeeds = Effect.fn("makeContextAgentAccountsFeeds")(function* (
  httpClient: HttpClient.HttpClient,
  options: ContextAgentAccountsFeedOptions = {},
) {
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
    refresh: (appUrl) =>
      Effect.scoped(
        Effect.flatMap(
          RcMap.getOption(apps, normalizeAppUrl(appUrl)),
          Option.match({ onNone: () => Effect.void, onSome: (app) => app.wake }),
        ),
      ),
  } satisfies ContextAgentAccountsFeeds;
});
