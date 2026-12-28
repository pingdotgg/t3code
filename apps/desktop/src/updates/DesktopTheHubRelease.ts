/**
 * DesktopTheHubRelease - whether The Hub, the renamed app on new install ids, has been released.
 * Once it has, this install can't update in place, so the updater stops offering TruHub builds
 * and DesktopTheHubBridge offers to install The Hub instead.
 *
 * @module DesktopTheHubRelease
 */
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopWorkUpdateFeed from "./DesktopWorkUpdateFeed.ts";
import {
  GitHubReleaseListing,
  LEGACY_APP_ID,
  selectTheHubRelease,
  theHubReleaseFromManifest,
  type TheHubRelease,
} from "./theHubRelease.ts";

export class DesktopTheHubRelease extends Context.Service<
  DesktopTheHubRelease,
  {
    /** False for builds that never move: dev, Work, Windows, .deb, a custom home, The Hub itself. */
    readonly enabled: boolean;
    /** The last answer, looked up again once it is older than a few minutes. */
    readonly latest: Effect.Effect<Option.Option<TheHubRelease>>;
    /** Looks up now. A failed lookup keeps the last answer. */
    readonly refresh: Effect.Effect<Option.Option<TheHubRelease>>;
  }
>()("@t3tools/desktop/updates/DesktopTheHubRelease") {}

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-the-hub");

const LOOKUP_MAX_AGE_MILLIS = 10 * 60 * 1000;
const decodeListing = HttpClientResponse.schemaBodyJson(GitHubReleaseListing);

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const config = yield* DesktopConfig.DesktopConfig;
  const workFeed = yield* DesktopWorkUpdateFeed.DesktopWorkUpdateFeed;
  // Release downloads redirect to GitHub's storage host.
  const httpClient = HttpClient.followRedirects(yield* HttpClient.HttpClient);

  const enabled =
    (INSTALL_IDENTITY.appId as string) === LEGACY_APP_ID &&
    environment.isPackaged &&
    !environment.isDevelopment &&
    // A Work build must never be replaced by a public build.
    !workFeed.enabled &&
    // A custom home is a second install; moving it would move the wrong data.
    Option.isNone(config.t3Home) &&
    (environment.platform === "darwin" ||
      (environment.platform === "linux" && Option.isSome(config.appImagePath)));

  const answerRef = yield* Ref.make(Option.none<TheHubRelease>());
  const checkedAtRef = yield* Ref.make(Option.none<number>());

  const get = (url: string) =>
    HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeaders({ "User-Agent": "desktop-app" }),
      httpClient.execute,
      Effect.flatMap(HttpClientResponse.filterStatusOk),
    );
  const fromApi = get(
    `https://api.github.com/repos/${INSTALL_IDENTITY.releaseRepository}/releases?per_page=50`,
  ).pipe(Effect.flatMap(decodeListing), Effect.map(selectTheHubRelease));
  // The API allows 60 unsigned requests an hour per IP, and an office shares one. The latest
  // release's manifest has no such limit, so a refused API call still finds The Hub before the
  // updater could download its build.
  const fromLatestManifest = get(
    `https://github.com/${INSTALL_IDENTITY.releaseRepository}/releases/latest/download/${
      environment.platform === "darwin" ? "latest-mac.yml" : "latest-linux.yml"
    }`,
  ).pipe(
    Effect.flatMap((response) => response.text),
    Effect.map(theHubReleaseFromManifest),
  );

  const refresh = Effect.gen(function* () {
    if (!enabled) return Option.none<TheHubRelease>();
    const lookup = yield* fromApi.pipe(
      Effect.timeout("30 seconds"),
      Effect.catch(() => fromLatestManifest.pipe(Effect.timeout("30 seconds"))),
      Effect.option,
    );
    yield* Ref.set(checkedAtRef, Option.some(yield* Clock.currentTimeMillis));
    // An outage is not an answer; the last one stands.
    if (Option.isNone(lookup)) {
      yield* logWarning("could not look for The Hub's release");
      return yield* Ref.get(answerRef);
    }
    const found = Option.fromNullishOr(lookup.value);
    const previous = yield* Ref.getAndSet(answerRef, found);
    if (Option.isSome(found) && Option.isNone(previous)) {
      yield* logInfo("The Hub is released", { version: found.value.version });
    }
    return found;
  }).pipe(Effect.withSpan("desktop.theHub.refresh"));

  const latest = Effect.gen(function* () {
    const checkedAt = yield* Ref.get(checkedAtRef);
    const now = yield* Clock.currentTimeMillis;
    if (Option.isSome(checkedAt) && now - checkedAt.value < LOOKUP_MAX_AGE_MILLIS) {
      return yield* Ref.get(answerRef);
    }
    return yield* refresh;
  });

  return DesktopTheHubRelease.of({ enabled, latest, refresh });
});

export const layer = Layer.effect(DesktopTheHubRelease, make);

/** Builds that never move to The Hub, and tests. */
export const layerNone = Layer.succeed(
  DesktopTheHubRelease,
  DesktopTheHubRelease.of({
    enabled: false,
    latest: Effect.succeedNone,
    refresh: Effect.succeedNone,
  }),
);
