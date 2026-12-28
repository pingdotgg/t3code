/**
 * DesktopWorkUpdateFeed - where a Work build of The Hub gets its update feed. Work builds carry
 * TruSphere-private code, so they never update from the public GitHub feed: before every check the
 * app asks its own server for a short-lived token to the private Work channel.
 *
 * @module DesktopWorkUpdateFeed
 */
import {
  WORK_UPDATE_TOKEN_ROUTE,
  WorkUpdateFeedProblem,
  WorkUpdateTokenResult,
  type WorkUpdateTokenRequest,
} from "@t3tools/contracts/workUpdates";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";

// Set by apps/desktop/vite.config.ts: true when the build includes an extension (TRUCODE_EXTENSION_DIR).
declare const __TRUCODE_WORK_UPDATES__: boolean | undefined;

/** Whether this build updates from the private Work channel. Fixed when the app is built. */
const isWorkBuild =
  typeof __TRUCODE_WORK_UPDATES__ !== "undefined" && __TRUCODE_WORK_UPDATES__ === true;

export class DesktopWorkUpdateFeedError extends Schema.TaggedError<DesktopWorkUpdateFeedError>()(
  "DesktopWorkUpdateFeedError",
  {
    problem: WorkUpdateFeedProblem,
    /** Safe to show and log; never a token. */
    detail: Schema.String,
  },
) {
  // Clients show their own copy for `problem`; this English text serves logs and older renderers.
  override get message(): string {
    switch (this.problem) {
      case "not-connected":
        return "Connect to TruSphere to get Work updates.";
      case "disabled":
        return "Work updates aren't enabled for you.";
      case "not-published":
        return "No Work update published yet.";
      case "error":
        return `Couldn't reach the Work update channel: ${this.detail}`;
    }
  }
}

/**
 * The Work channel's own refusals among electron-updater's errors: no manifest yet (404), and the
 * flag turned off since the token was issued (403, re-checked on every request). A 403 counts only
 * from the feed's host: after the redirect it is the storage host's refusal.
 */
export const workFeedErrorOf = (
  cause: unknown,
  during: "check" | "download",
  feedUrl: string | undefined,
): DesktopWorkUpdateFeedError | undefined => {
  if (typeof cause !== "object" || cause === null) return undefined;
  const { code, statusCode, message } = cause as {
    readonly code?: unknown;
    readonly statusCode?: unknown;
    readonly message?: unknown;
  };
  if (during === "check" && code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND") {
    return new DesktopWorkUpdateFeedError({ problem: "not-published", detail: "HTTP 404" });
  }
  const disabled = new DesktopWorkUpdateFeedError({ problem: "disabled", detail: "HTTP 403" });
  if (during === "check") return statusCode === 403 ? disabled : undefined;
  // A download's refusal is a plain Error naming the URL: `Cannot download "<url>", status 403`.
  const refusal =
    typeof message === "string" ? /^Cannot download "([^"]+)", status 403\b/u.exec(message) : null;
  if (refusal === null || feedUrl === undefined || !URL.canParse(refusal[1]!)) return undefined;
  return new URL(refusal[1]!).origin === new URL(feedUrl).origin ? disabled : undefined;
};

export interface WorkUpdateFeedGrant {
  readonly feedUrl: string;
  readonly token: string;
  readonly expiresAtMillis: number;
}

export class DesktopWorkUpdateFeed extends Context.Service<
  DesktopWorkUpdateFeed,
  {
    readonly enabled: boolean;
    /** A fresh token for the Work channel, from this app's own server. */
    readonly fetchGrant: Effect.Effect<WorkUpdateFeedGrant, DesktopWorkUpdateFeedError>;
  }
>()("@t3tools/desktop/updates/DesktopWorkUpdateFeed") {}

const fail = (problem: WorkUpdateFeedProblem, detail: string) =>
  Effect.fail(new DesktopWorkUpdateFeedError({ problem, detail }));

const decodeResult = HttpClientResponse.schemaBodyJson(WorkUpdateTokenResult);

/** @public */
export const make = Effect.fn("DesktopWorkUpdateFeed.make")(function* (enabled: boolean) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const httpClient = yield* HttpClient.HttpClient;

  const fetchGrant = Effect.gen(function* () {
    const platform =
      environment.platform === "darwin"
        ? "mac"
        : environment.platform === "linux"
          ? "linux"
          : undefined;
    // An Intel build on Apple silicon updates to the arm64 build.
    const arch = environment.runtimeInfo.hostArch;
    if (platform === undefined || arch === "other") {
      return yield* fail("error", "Work updates are available on macOS and Linux only.");
    }
    const bearer = yield* localAuth.getBearerToken.pipe(
      Effect.catch(() => fail("error", "This app's server isn't ready.")),
    );
    const config = yield* (yield* pool.primary).currentConfig;
    if (Option.isNone(config)) return yield* fail("error", "This app's server isn't ready.");
    const body: WorkUpdateTokenRequest = {
      platform,
      arch,
      currentVersion: environment.appVersion,
    };
    const result = yield* HttpClientRequest.post(
      new URL(WORK_UPDATE_TOKEN_ROUTE, config.value.httpBaseUrl).href,
    ).pipe(
      HttpClientRequest.bearerToken(bearer),
      HttpClientRequest.bodyJsonUnsafe(body),
      httpClient.execute,
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(decodeResult),
      Effect.timeout("30 seconds"),
      Effect.catch(() => fail("error", "This app's server did not answer.")),
    );
    if (result._tag === "Refused") return yield* fail(result.problem, result.detail);
    const now = yield* Clock.currentTimeMillis;
    return {
      feedUrl: result.feedUrl,
      token: result.token,
      expiresAtMillis: now + result.expiresIn * 1000,
    } satisfies WorkUpdateFeedGrant;
  }).pipe(Effect.withSpan("desktop.workUpdateFeed.fetchGrant"));

  return DesktopWorkUpdateFeed.of({ enabled, fetchGrant });
});

export const layer = Layer.effect(DesktopWorkUpdateFeed, make(isWorkBuild));

/** A public build's feed, for tests and builds without the Work package. */
export const layerPublic = Layer.succeed(
  DesktopWorkUpdateFeed,
  DesktopWorkUpdateFeed.of({
    enabled: false,
    fetchGrant: fail("error", "This build has no Work update channel."),
  }),
);
