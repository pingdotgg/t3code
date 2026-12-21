import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { beforeEach, vi } from "vite-plus/test";

const { openExternalMock, writeTextMock, showMessageBoxMock, appNameMock } = vi.hoisted(() => ({
  openExternalMock: vi.fn(),
  writeTextMock: vi.fn(),
  showMessageBoxMock: vi.fn(),
  appNameMock: vi.fn(),
}));

vi.mock("electron", () => ({
  shell: {
    openExternal: openExternalMock,
  },
  clipboard: {
    writeText: writeTextMock,
  },
  app: { getApplicationNameForProtocol: appNameMock },
  dialog: { showMessageBox: showMessageBoxMock },
  BrowserWindow: { getFocusedWindow: () => null },
}));

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronShell from "./ElectronShell.ts";

describe("ElectronShell", () => {
  beforeEach(() => {
    openExternalMock.mockReset();
    writeTextMock.mockReset();
    showMessageBoxMock.mockReset();
    appNameMock.mockReset();
  });

  it.effect("opens remote SSH editor URLs", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const electronShell = yield* ElectronShell.ElectronShell;
      const result = yield* electronShell.openExternal(
        "vscode://vscode-remote/ssh-remote+user%40example.com/home/user/project",
      );

      assert.equal(result, true);
      assert.deepEqual(openExternalMock.mock.calls, [
        ["vscode://vscode-remote/ssh-remote+user%40example.com/home/user/project"],
      ]);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("opens local editor file deep links", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const urls = [
        "cursor://file/Users/me/repo/file.md:186",
        "vscode://file/Users/me/repo/file.md:3:7",
        "vscode-insiders://file/Users/me/repo/file.md",
        "vscodium://file/C:/Users/me/repo/file.md:3",
      ];
      const electronShell = yield* ElectronShell.ElectronShell;
      const results = yield* Effect.forEach(urls, (url) => electronShell.openExternal(url));

      assert.deepEqual(results, [true, true, true, true]);
      assert.deepEqual(
        openExternalMock.mock.calls,
        urls.map((url) => [url]),
      );
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("does not open editor URLs that are not absolute local file links", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const electronShell = yield* ElectronShell.ElectronShell;
      const results = yield* Effect.forEach(
        [
          "cursor://user@file/Users/me/repo/file.md",
          "cursor://:secret@file/Users/me/repo/file.md",
          "cursor://file:8080/Users/me/repo/file.md",
          "cursor://anysphere.cursor-deeplink/prompt?text=hi",
          "vscode://vscode.git/clone?url=https%3A%2F%2Fexample.com%2Frepo.git",
          "cursor://file",
          "cursor://file/",
          "cursor:file/Users/me/repo/file.md",
          "foo://file/Users/me/repo/file.md",
          "zed://file/Users/me/repo/file.md",
          "jetbrains://file/Users/me/repo/file.md",
          "javascript:alert(1)",
        ],
        (url) => electronShell.openExternal(url),
      );

      assert.deepEqual(results, Array(12).fill(false));
      assert.equal(openExternalMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("does not open editor URLs that mix up link shapes", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);

      const electronShell = yield* ElectronShell.ElectronShell;
      const results = yield* Effect.all([
        electronShell.openExternal("zed://extension/attacker"),
        electronShell.openExternal("vscode://ssh/example.com/home/user/project"),
        electronShell.openExternal("jetbrains://idea/navigate/reference?project=x&path=y"),
        electronShell.openExternal("jetbrains://gateway/ssh/environment?launchIde=true"),
        electronShell.openExternal("jetbrains://gateway/com.example.provider/connect?h=x"),
      ]);

      assert.deepEqual(results, [false, false, false, false, false]);
      assert.equal(openExternalMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("does not open unsafe external URLs", () =>
    Effect.gen(function* () {
      const electronShell = yield* ElectronShell.ElectronShell;
      const result = yield* electronShell.openExternal("file:///etc/passwd");

      assert.equal(result, false);
      assert.equal(openExternalMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("opens custom scheme links only when a user rule allows them", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);
      appNameMock.mockResolvedValue("Portfolio");
      showMessageBoxMock.mockResolvedValue({ response: 0 });
      const electronShell = yield* ElectronShell.ElectronShell;
      const rules = ["portfolio://ws/*"];

      assert.equal(yield* electronShell.openExternal("portfolio://ws/schema"), false);
      assert.equal(
        yield* electronShell.openExternal("portfolio://other/schema", Effect.succeed(rules)),
        false,
      );
      assert.equal(
        yield* electronShell.openExternal(
          "javascript://ws/x%0Aalert(1)",
          Effect.succeed(["javascript://"]),
        ),
        false,
      );
      assert.equal(openExternalMock.mock.calls.length, 0);
      assert.equal(showMessageBoxMock.mock.calls.length, 0);

      assert.equal(
        yield* electronShell.openExternal("portfolio://ws/schema", Effect.succeed(rules)),
        true,
      );
      assert.deepEqual(openExternalMock.mock.calls, [["portfolio://ws/schema"]]);
      assert.equal(showMessageBoxMock.mock.calls.length, 1);
      assert.include(showMessageBoxMock.mock.calls[0]![0].message, "Portfolio");

      // The rule was confirmed once; later opens go straight through.
      assert.equal(
        yield* electronShell.openExternal("portfolio://ws/other", Effect.succeed(rules)),
        true,
      );
      assert.equal(showMessageBoxMock.mock.calls.length, 1);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it.effect("remembers only checked approvals and forgets them when the rule is removed", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);
      const store = yield* DesktopAppSettings.DesktopAppSettings;
      const rule = "notes://open/*";
      const open = ElectronShell.make.openExternal(
        "notes://open/one",
        Effect.succeed([rule]),
        store,
      );
      showMessageBoxMock
        .mockResolvedValueOnce({ response: 1, checkboxChecked: true })
        .mockResolvedValueOnce({ response: 0, checkboxChecked: true })
        .mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      assert.isFalse(yield* open);
      assert.deepEqual((yield* store.get).approvedLinkRules, []);
      assert.isTrue(yield* open);
      assert.deepEqual((yield* store.get).approvedLinkRules, [rule]);
      yield* ElectronShell.retainLinkApprovals(store, []);
      assert.deepEqual((yield* store.get).approvedLinkRules, []);
      assert.isTrue(yield* open);
      assert.equal(showMessageBoxMock.mock.calls.length, 3);
      assert.deepEqual((yield* store.get).approvedLinkRules, []);
    }).pipe(Effect.provide(DesktopAppSettings.layerTest())),
  );

  it.effect("a click during removal reads the committed rules before prompting", () =>
    Effect.gen(function* () {
      const store = yield* DesktopAppSettings.DesktopAppSettings;
      let rules = ["queue://open/*"];
      const writing = yield* Deferred.make<void>();
      const commit = yield* Deferred.make<void>();
      const removal = yield* Effect.forkChild(
        ElectronShell.withLinkSettings(
          Effect.gen(function* () {
            yield* ElectronShell.retainLinkApprovals(store, []);
            yield* Deferred.succeed(writing, undefined);
            yield* Deferred.await(commit);
            rules = [];
          }),
        ),
      );
      yield* Deferred.await(writing);
      const click = yield* ElectronShell.make
        .openExternal(
          "queue://open/item",
          Effect.sync(() => rules),
          store,
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(commit, undefined);
      yield* Fiber.join(removal);
      assert.isFalse(yield* Fiber.join(click));
      assert.equal(showMessageBoxMock.mock.calls.length, 0);
    }).pipe(Effect.provide(DesktopAppSettings.layerTest())),
  );

  it.effect("a stale confirmation cannot approve a re-added rule or consume its new prompt", () =>
    Effect.gen(function* () {
      const store = yield* DesktopAppSettings.DesktopAppSettings;
      const rule = "tasks://open/*";
      const open = ElectronShell.make.openExternal(
        "tasks://open/item",
        Effect.succeed([rule]),
        store,
      );
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const stale = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
      const current = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
      openExternalMock.mockResolvedValue(undefined);
      showMessageBoxMock
        .mockImplementationOnce(() => {
          first.resolve();
          return stale.promise;
        })
        .mockImplementationOnce(() => {
          second.resolve();
          return current.promise;
        });
      const oldClick = yield* Effect.forkChild(open);
      yield* Effect.promise(() => first.promise);
      yield* ElectronShell.withLinkSettings(ElectronShell.retainLinkApprovals(store, []));
      const newClick = yield* Effect.forkChild(open);
      yield* Effect.promise(() => second.promise);
      stale.resolve({ response: 0, checkboxChecked: true });
      assert.isFalse(yield* Fiber.join(oldClick));
      assert.deepEqual((yield* store.get).approvedLinkRules, []);
      current.resolve({ response: 0, checkboxChecked: false });
      assert.isTrue(yield* Fiber.join(newClick));
      assert.equal(openExternalMock.mock.calls.length, 1);
    }).pipe(Effect.provide(DesktopAppSettings.layerTest())),
  );

  it.effect.each(["write error", "disabled persistence"] as const)(
    "warns on %s but keeps the launch and session approval",
    (failure) =>
      Effect.gen(function* () {
        const store = yield* DesktopAppSettings.DesktopAppSettings;
        const host = failure === "write error" ? "open" : "view";
        const open = ElectronShell.make.openExternal(
          `calendar://${host}/event`,
          Effect.succeed([`calendar://${host}/*`]),
          {
            get: store.get,
            updateApprovedLinkRules: () =>
              failure === "disabled persistence"
                ? Effect.succeed(false)
                : Effect.fail(
                    new DesktopAppSettings.DesktopSettingsWriteError({
                      operation: "replace-settings-file",
                      path: "settings.json",
                      cause: new Error("disk full"),
                    }),
                  ),
          },
        );
        showMessageBoxMock
          .mockResolvedValueOnce({ response: 0, checkboxChecked: true })
          .mockResolvedValueOnce({ response: 0 });
        openExternalMock.mockResolvedValue(undefined);
        assert.isTrue(yield* open);
        assert.equal(showMessageBoxMock.mock.calls[1]![0].type, "warning");
        assert.isTrue(yield* open);
        assert.equal(showMessageBoxMock.mock.calls.length, 2);
      }).pipe(Effect.provide(DesktopAppSettings.layerTest())),
  );
  it.effect("skips the dialog only for a saved rule that is still allowed", () =>
    Effect.gen(function* () {
      openExternalMock.mockResolvedValue(undefined);
      const store = yield* DesktopAppSettings.DesktopAppSettings;
      const url = "reader://book/one";
      assert.isFalse(yield* ElectronShell.make.openExternal(url, Effect.succeed([]), store));
      assert.isTrue(
        yield* ElectronShell.make.openExternal(url, Effect.succeed(["reader://book/*"]), store),
      );
      assert.equal(showMessageBoxMock.mock.calls.length, 0);
    }).pipe(
      Effect.provide(
        DesktopAppSettings.layerTest({
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          approvedLinkRules: ["reader://book/*"],
        }),
      ),
    ),
  );

  it.effect("does not open a custom scheme link the user declines", () =>
    Effect.gen(function* () {
      showMessageBoxMock.mockResolvedValue({ response: 1 });
      appNameMock.mockResolvedValue("");
      const electronShell = yield* ElectronShell.ElectronShell;

      assert.equal(
        yield* electronShell.openExternal("myapp://open/thing", Effect.succeed(["myapp://open/*"])),
        false,
      );
      assert.equal(openExternalMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronShell.layer)),
  );

  it("keeps popup and navigation parsing free of custom rules", () => {
    assert.isTrue(Option.isNone(ElectronShell.parseSafeExternalUrl("portfolio://ws/schema")));
    assert.isTrue(
      Option.isSome(
        ElectronShell.parseSafeExternalUrl("portfolio://ws/schema", ["portfolio://ws/*"]),
      ),
    );
  });
});
