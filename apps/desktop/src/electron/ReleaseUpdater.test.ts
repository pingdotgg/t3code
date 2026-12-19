import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { GitHubReleaseOffer } from "../updates/githubReleaseUpdate.ts";
import * as ReleaseUpdater from "./ReleaseUpdater.ts";

const offer: GitHubReleaseOffer = {
  version: "2026.1207.10",
  tag: "trogonai-code-desktop@v2026.1207.10",
  downloadUrl: "https://example.com/update.dmg",
  sha256: "a".repeat(64),
  size: 100,
  notes: "## notes",
  releaseDate: "2026-12-08T20:02:52Z",
};

function fixture(
  overrides: Partial<ReleaseUpdater.ReleaseUpdateHost> & {
    readonly bundleIds?: Record<string, string>;
  } = {},
) {
  const calls: string[] = [];
  const events: Array<[string, unknown]> = [];
  const bundleIds = overrides.bundleIds ?? {};
  const host: ReleaseUpdater.ReleaseUpdateHost = {
    currentVersion: "2026.1207.0",
    appBundle: "/Applications/TrogonAi Code Desktop.app",
    pid: 42,
    findUpdate: Effect.succeedSome(offer),
    assertWritable: (directory) => Effect.sync(() => void calls.push(`writable ${directory}`)),
    makeTempDirectory: Effect.succeed("/tmp/work"),
    resetDirectory: (directory) => Effect.sync(() => void calls.push(`reset ${directory}`)),
    removeDirectory: (directory) => Effect.sync(() => void calls.push(`remove ${directory}`)),
    download: (_url, _file, onProgress) =>
      Effect.sync(() => {
        onProgress(50);
        return offer.sha256;
      }),
    attach: () => Effect.sync(() => (calls.push("attach"), "/Volumes/Update")),
    detach: () => Effect.sync(() => void calls.push("detach")),
    findApp: (mountPoint) => Effect.succeed(`${mountPoint}/TrogonAi Code Desktop.app`),
    copyBundle: (_source, destination) => Effect.sync(() => void calls.push(`copy ${destination}`)),
    readBundleId: (bundle) => Effect.succeed(bundleIds[bundle] ?? "com.trogonai.code.desktop"),
    spawnInstaller: (args) => Effect.sync(() => void calls.push(`install ${args.join("|")}`)),
    quit: Effect.sync(() => void calls.push("quit")),
    ...overrides,
  };
  const updater = ReleaseUpdater.make(host);
  const listen = Effect.forEach(
    [
      "checking-for-update",
      "update-available",
      "update-not-available",
      "download-progress",
      "update-downloaded",
    ],
    (name) => updater.on(name, (payload: unknown) => void events.push([name, payload])),
  );
  return { updater, calls, events, listen };
}

const names = (events: ReadonlyArray<[string, unknown]>) => events.map(([name]) => name);

describe("ReleaseUpdater", () => {
  it.effect("prepares only a downloaded update before shutdown", () =>
    Effect.gen(function* () {
      const { updater, calls } = fixture();
      assert.isTrue(Exit.isFailure(yield* Effect.exit(updater.prepareInstall)));
      yield* updater.checkForUpdates(false);
      yield* updater.downloadUpdate;
      yield* updater.prepareInstall;
      assert.isFalse(calls.includes("quit"));
    }),
  );

  it.effect("offers the release and reports when nothing is newer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { updater, events, listen } = fixture();
        yield* listen;
        yield* updater.checkForUpdates(false);
        assert.deepEqual(events, [
          ["checking-for-update", undefined],
          [
            "update-available",
            {
              version: offer.version,
              releaseNotes: "## notes",
              releaseDate: offer.releaseDate,
            },
          ],
        ]);

        const none = fixture({ findUpdate: Effect.succeedNone });
        yield* none.listen;
        yield* none.updater.checkForUpdates(false);
        assert.deepEqual(names(none.events), ["checking-for-update", "update-not-available"]);
      }),
    ),
  );

  it.effect("turns a failed check into an updater error", () =>
    Effect.gen(function* () {
      const failing = fixture({
        findUpdate: Effect.fail(
          new ReleaseUpdater.ReleaseUpdateError({ step: "check", detail: "offline" }),
        ),
      });
      const exit = yield* Effect.exit(failing.updater.checkForUpdates(false));
      assert.isTrue(Exit.isFailure(exit));
      const fixtureWithDefect = fixture({ findUpdate: Effect.die("unexpected") });
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(fixtureWithDefect.updater.checkForUpdates(false))),
      );
    }),
  );

  it.effect("stages a verified bundle and always detaches", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { updater, calls, events, listen } = fixture();
        yield* listen;
        yield* updater.checkForUpdates(false);
        yield* updater.downloadUpdate;
        assert.deepEqual(names(events).slice(2), [
          "download-progress",
          "download-progress",
          "update-downloaded",
        ]);
        assert.deepEqual(events.at(-1), [
          "update-downloaded",
          {
            version: offer.version,
            downloadedFile:
              "/Applications/.TrogonAi Code Desktop.app.update/TrogonAi Code Desktop.app",
          },
        ]);
        assert.deepEqual(
          calls.filter((call) => call === "attach" || call === "detach"),
          ["attach", "detach"],
        );
        assert.include(calls, "remove /tmp/work");
      }),
    ),
  );

  it.effect("fails the download without staging anything on a bad digest", () =>
    Effect.gen(function* () {
      const { updater, calls } = fixture({ download: () => Effect.succeed("b".repeat(64)) });
      yield* updater.checkForUpdates(false);
      const exit = yield* Effect.exit(updater.downloadUpdate);
      assert.isTrue(Exit.isFailure(exit));
      assert.notInclude(calls, "attach");
      assert.include(calls, "remove /Applications/.TrogonAi Code Desktop.app.update");
      const install = yield* Effect.exit(
        updater.quitAndInstall({ isSilent: false, isForceRunAfter: true }),
      );
      assert.isTrue(Exit.isFailure(install));
      assert.notInclude(calls.join("\n"), "install ");
    }),
  );

  it.effect("fails when there is no offer, the folder is read only, or the bundle id differs", () =>
    Effect.gen(function* () {
      const noOffer = fixture({ findUpdate: Effect.succeedNone });
      yield* noOffer.updater.checkForUpdates(false);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(noOffer.updater.downloadUpdate)));

      const readOnly = fixture({
        assertWritable: () =>
          Effect.fail(
            new ReleaseUpdater.ReleaseUpdateError({ step: "writable", detail: "read only" }),
          ),
      });
      yield* readOnly.updater.checkForUpdates(false);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(readOnly.updater.downloadUpdate)));
      assert.notInclude(readOnly.calls, "attach");

      const mismatch = fixture({
        bundleIds: {
          "/Applications/.TrogonAi Code Desktop.app.update/TrogonAi Code Desktop.app":
            "com.example.other",
        },
      });
      yield* mismatch.updater.checkForUpdates(false);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(mismatch.updater.downloadUpdate)));
      assert.include(mismatch.calls, "detach");
      assert.include(mismatch.calls, "remove /Applications/.TrogonAi Code Desktop.app.update");
    }),
  );

  it.effect("hands the swap to the installer script, then quits", () =>
    Effect.gen(function* () {
      const { updater, calls } = fixture();
      yield* updater.checkForUpdates(false);
      yield* updater.downloadUpdate;
      yield* updater.quitAndInstall({ isSilent: false, isForceRunAfter: true });
      assert.deepEqual(calls.slice(-2), [
        "install 42|/Applications/TrogonAi Code Desktop.app|/Applications/.TrogonAi Code Desktop.app.update/TrogonAi Code Desktop.app|/Applications/.TrogonAi Code Desktop.app.backup|/Applications/.TrogonAi Code Desktop.app.update|1",
        "quit",
      ]);
    }),
  );

  it("keeps the old bundle unless the new one moved into place", () => {
    assert.include(ReleaseUpdater.INSTALL_SCRIPT, 'mv "$backup" "$current"');
    assert.include(ReleaseUpdater.INSTALL_SCRIPT, 'rm -rf "$backup"; fi');
  });
});
