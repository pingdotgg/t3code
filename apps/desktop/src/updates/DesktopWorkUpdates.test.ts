import { assert, describe, it } from "@effect/vitest";
import type { WorkUpdateFeedProblem } from "@t3tools/contracts/workUpdates";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import * as DesktopWorkUpdateFeed from "./DesktopWorkUpdateFeed.ts";
import { flushCallbacks, makeHarness, type UpdatesHarnessOptions } from "./updatesTestHarness.ts";

const FEED = "https://trusphere.example.test/api/v1/trucode/updates/work/";
// TestClock starts at 0: a grant expiring after a day is fresh, one in a minute is about to lapse.
const grant = (token: string, expiresAtMillis = 86_400_000) =>
  Effect.succeed({ feedUrl: FEED, token, expiresAtMillis });

const workHarness = (options: UpdatesHarnessOptions) =>
  makeHarness({
    // The mock feed is the dev server's; a Work build must not fall back to it either.
    env: { T3CODE_DESKTOP_MOCK_UPDATES: "false" },
    ...options,
  });

const run = <A, E>(
  harness: ReturnType<typeof makeHarness>,
  body: Effect.Effect<A, E, DesktopUpdates.DesktopUpdates | Scope.Scope>,
) => Effect.scoped(body).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));

describe("DesktopUpdates in a Work build", () => {
  it.effect("fetches a token before every check and never uses GitHub or the mirror", () => {
    let issued = 0;
    const harness = workHarness({
      workFeedGrant: Effect.suspend(() => grant(`token-${++issued}`)),
      // An administrator's mirror serves public builds; a Work build ignores it.
      policy: {
        mode: "auto",
        feedUrl: "https://updates.example.com/t3code",
        allowNightly: true,
        message: "Managed by Example",
      },
    });
    return run(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        // No app-update.yml exists in the harness: the Work feed alone makes updates available.
        assert.equal((yield* updates.getState).status, "idle");
        assert.deepEqual(harness.updaterCalls, []);

        yield* updates.check("poll");
        yield* updates.check("poll");

        assert.deepEqual(harness.updaterCalls, [
          "fetchGrant",
          "setFeedURL",
          "setRequestHeaders",
          "checkForUpdates",
          "fetchGrant",
          "setFeedURL",
          "setRequestHeaders",
          "checkForUpdates",
        ]);
        assert.deepEqual(harness.feedUrls(), [
          { provider: "generic", url: FEED },
          { provider: "generic", url: FEED },
        ]);
        assert.deepEqual(harness.requestHeaders(), { Authorization: "Bearer token-2" });
        assert.isTrue(harness.disableDifferentialDownload());
      }),
    );
  });

  it.effect("leaves a public build on its own feed, without tokens", () => {
    const harness = makeHarness();
    return run(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        assert.equal(harness.workGrantCount(), 0);
        assert.isNull(harness.requestHeaders());
        assert.isFalse(harness.disableDifferentialDownload());
        assert.deepEqual(
          harness.updaterCalls.filter((call) => call === "checkForUpdates"),
          ["checkForUpdates"],
        );
      }),
    );
  });

  it.effect("shows why the Work channel refused and never checks another feed", () =>
    Effect.gen(function* () {
      const problems: ReadonlyArray<[WorkUpdateFeedProblem, string]> = [
        ["not-connected", "Connect to TruSphere to get Work updates."],
        ["disabled", "Work updates aren't enabled for you."],
        ["error", "Couldn't reach the Work update channel: HTTP 500"],
      ];
      for (const [problem, message] of problems) {
        const harness = workHarness({
          workFeedGrant: Effect.fail(
            new DesktopWorkUpdateFeed.DesktopWorkUpdateFeedError({
              problem,
              detail: problem === "error" ? "HTTP 500" : problem,
            }),
          ),
        });
        const state = yield* run(
          harness,
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const result = yield* updates.check("poll");
            assert.isTrue(result.checked);
            return yield* updates.getState;
          }),
        );
        assert.equal(harness.checkCount(), 0, problem);
        assert.deepEqual(harness.feedUrls(), [], problem);
        assert.equal(state.status, "error", problem);
        assert.equal(state.workFeedProblem, problem);
        assert.equal(state.message, message);
      }
    }),
  );

  it.effect("reads the channel's own refusals in electron-updater's errors", () =>
    Effect.gen(function* () {
      const notFound = Object.assign(new Error("Cannot find channel"), {
        code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
      });
      const forbidden = Object.assign(new Error("HttpError: 403"), { statusCode: 403 });
      const results: Array<[string, string | undefined, string | null]> = [];
      for (const cause of [notFound, forbidden]) {
        const harness = workHarness({
          workFeedGrant: grant("token"),
          checkForUpdates: Effect.fail(
            new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({ channel: "latest", cause }),
          ),
        });
        const state = yield* run(
          harness,
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("poll");
            return yield* updates.getState;
          }),
        );
        results.push([state.status, state.workFeedProblem, state.message]);
      }
      assert.deepEqual(results, [
        // An empty channel is up to date, not failing.
        ["up-to-date", "not-published", null],
        ["error", "disabled", "Work updates aren't enabled for you."],
      ]);
    }),
  );

  it("counts a download's 403 as the flag only when the feed's host refused", () => {
    const refusal = (url: string) => new Error(`Cannot download "${url}", status 403: Forbidden`);
    assert.equal(
      DesktopWorkUpdateFeed.workFeedErrorOf(refusal(`${FEED}TheHub.zip`), "download", FEED)
        ?.problem,
      "disabled",
    );
    assert.isUndefined(
      DesktopWorkUpdateFeed.workFeedErrorOf(
        refusal("https://storage.googleapis.com/bucket/TheHub.zip"),
        "download",
        FEED,
      ),
    );
  });

  it.effect("clears the Work problem once the channel answers again", () => {
    let refuse = true;
    const harness = workHarness({
      workFeedGrant: Effect.suspend(() =>
        refuse
          ? Effect.fail(
              new DesktopWorkUpdateFeed.DesktopWorkUpdateFeedError({
                problem: "not-connected",
                detail: "sign-in-required",
              }),
            )
          : grant("token"),
      ),
    });
    return run(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        assert.equal((yield* updates.getState).workFeedProblem, "not-connected");

        refuse = false;
        yield* updates.check("poll");
        harness.emit("update-not-available");
        yield* flushCallbacks;
        const state = yield* updates.getState;
        assert.equal(state.status, "up-to-date");
        assert.isUndefined(state.workFeedProblem);
      }),
    );
  });

  it.effect("gets a new token for a download when the check's token is about to lapse", () =>
    Effect.gen(function* () {
      const callsBeforeDownload = (expiresAtMillis: number) => {
        let issued = 0;
        const harness = workHarness({
          workFeedGrant: Effect.suspend(() => grant(`token-${++issued}`, expiresAtMillis)),
        });
        return run(
          harness,
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("poll");
            harness.emit("update-available", { version: "1.2.4" });
            yield* flushCallbacks;
            harness.updaterCalls.length = 0;
            const result = yield* updates.download;
            assert.isTrue(result.completed);
            return { calls: [...harness.updaterCalls], headers: harness.requestHeaders() };
          }),
        );
      };

      // The download's own refresh check sets a token; a fresh one is sent as is.
      const fresh = yield* callsBeforeDownload(86_400_000);
      assert.deepEqual(fresh.calls, [
        "fetchGrant",
        "setFeedURL",
        "setRequestHeaders",
        "checkForUpdates",
        "downloadUpdate",
      ]);

      const lapsing = yield* callsBeforeDownload(60_000);
      assert.deepEqual(lapsing.calls, [
        "fetchGrant",
        "setFeedURL",
        "setRequestHeaders",
        "checkForUpdates",
        "fetchGrant",
        "setFeedURL",
        "setRequestHeaders",
        "downloadUpdate",
      ]);
      assert.deepEqual(lapsing.headers, { Authorization: "Bearer token-3" });
    }),
  );

  it.effect("keeps a Work build off the Nightly track", () => {
    const harness = workHarness({ workFeedGrant: grant("token") });
    return run(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const error = yield* Effect.flip(updates.setChannel("nightly"));
        assert.equal(error._tag, "DesktopUpdateChannelManagedError");
      }),
    );
  });
});
