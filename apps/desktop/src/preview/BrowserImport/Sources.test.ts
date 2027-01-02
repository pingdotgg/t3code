// table with the same native bindings the source reads.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeSqlite from "node:sqlite";

import type { BrowserImportPathContext } from "./Sources.ts";
import {
  BROWSER_IMPORT_SOURCES,
  resolveCookieDatabase,
  isSourceInstalled,
  isSourceRunning,
  listSourceProfiles,
  sourcePathContext,
} from "./Sources.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const helium = BROWSER_IMPORT_SOURCES.find((source) => source.id === "helium")!;

const withSourceHome = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-sources-" });
  const context = yield* sourcePathContext.pipe(
    Effect.provideService(HostProcess.Environment, { HOME: home }),
    Effect.provideService(HostProcess.Platform, "darwin"),
  );
  yield* fileSystem.makeDirectory(userDataDirectory(context), { recursive: true });
  return context;
});

const userDataDirectory = (context: BrowserImportPathContext) => {
  const root = helium.userDataDirectory(context);
  if (root === undefined) throw new Error("Helium has no macOS user-data directory");
  return root;
};

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    FileSystem.FileSystem | Path.Path | Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
  >,
) => effect.pipe(Effect.provide(NodeServices.layer));

const writeCookieDatabase = (file: string, count: number) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    database.exec("create table cookies (host_key text, name text)");
    const insert = database.prepare("insert into cookies (host_key, name) values (?, ?)");
    for (let index = 0; index < count; index += 1) insert.run("example.test", `c${index}`);
    database.close();
  });

const writeFirefoxCookieDatabase = (
  file: string,
  defaultContainerCount: number,
  containerCount: number,
) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    database.exec("create table moz_cookies (originAttributes text not null)");
    const insert = database.prepare("insert into moz_cookies (originAttributes) values (?)");
    for (let index = 0; index < defaultContainerCount; index += 1) insert.run("");
    for (let index = 0; index < containerCount; index += 1) insert.run("^userContextId=2");
    database.close();
  });

describe("isSourceInstalled", () => {
  it.effect.each([["chrome", "google-chrome", undefined]] as const)(
    "discovers Linux %s profiles in %s with config home %s",
    ([sourceId, directory, configHome]) =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-sources-xdg-" });
          const xdgConfigHome =
            configHome === "relocated" || configHome === "chrome-override"
              ? path.join(home, "config")
              : configHome;
          const chromeConfigHome =
            configHome === "chrome-override" ? path.join(home, "chrome-config") : undefined;
          const context = yield* sourcePathContext.pipe(
            Effect.provideService(HostProcess.Environment, {
              HOME: home,
              XDG_CONFIG_HOME: xdgConfigHome,
              CHROME_CONFIG_HOME: chromeConfigHome,
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          const configRoot =
            chromeConfigHome ??
            (configHome === "relocated" ? path.join(home, "config") : path.join(home, ".config"));
          const source = BROWSER_IMPORT_SOURCES.find((source) => source.id === sourceId)!;
          const root = path.join(configRoot, directory);
          const database = path.join(root, "Default", "Network", "Cookies");
          assert.isFalse(yield* isSourceInstalled(source, context));
          yield* fileSystem.makeDirectory(path.dirname(database), { recursive: true });
          yield* writeCookieDatabase(database, 2);
          yield* fileSystem.writeFileString(
            path.join(root, "Local State"),
            '{"profile":{"info_cache":{"Default":{"name":"Fixture"}}}}',
          );

          assert.isTrue(yield* isSourceInstalled(source, context));
          assert.deepEqual(yield* listSourceProfiles(source, context), [
            { directory: "Default", name: "Fixture", cookieCount: 2 },
          ]);
          assert.equal(yield* resolveCookieDatabase(source, context, "Default"), database);
        }),
      ),
  );
});

const firefox = BROWSER_IMPORT_SOURCES.find((source) => source.id === "firefox")!;

describe("Firefox Snap profiles", () => {
  it.effect.skipIf(!symlinksSupported)(
    "finds Snap profiles with or without profiles.ini and checks their locks",
    () =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-firefox-snap-",
          });
          const context = yield* sourcePathContext.pipe(
            Effect.provideService(HostProcess.Environment, { HOME: home }),
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          const root = context.path.join(home, "snap", "firefox", "common", ".mozilla", "firefox");
          const directory = context.path.join(root, "abcd.default");
          yield* fileSystem.makeDirectory(directory, { recursive: true });
          yield* writeFirefoxCookieDatabase(`${directory}/cookies.sqlite`, 2, 1);
          yield* fileSystem.writeFileString(
            `${root}/profiles.ini`,
            "[Profile0]\nName=Personal\nIsRelative=1\nPath=abcd.default\n",
          );

          assert.isTrue(yield* isSourceInstalled(firefox, context));
          assert.deepEqual(yield* listSourceProfiles(firefox, context), [
            { directory, name: "Personal", cookieCount: 2 },
          ]);
          assert.equal(
            yield* resolveCookieDatabase(firefox, context, directory),
            context.path.join(directory, "cookies.sqlite"),
          );
          assert.isFalse(yield* isSourceRunning(firefox, context));
          yield* fileSystem.symlink("foreign-host:+4242", `${directory}/lock`);
          assert.isTrue(yield* isSourceRunning(firefox, context));
          yield* fileSystem.remove(`${directory}/lock`);
          assert.isFalse(yield* isSourceRunning(firefox, context));

          yield* fileSystem.remove(`${root}/profiles.ini`);
          assert.deepEqual(yield* listSourceProfiles(firefox, context), [
            { directory, name: "abcd.default", cookieCount: 2 },
          ]);
        }),
      ),
  );

  it.effect("qualifies colliding Snap profile names without changing directories or order", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-firefox-collision-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        const regularRoot = context.path.join(home, ".mozilla", "firefox");
        const snapRoot = context.path.join(
          home,
          "snap",
          "firefox",
          "common",
          ".mozilla",
          "firefox",
        );
        const regularDir = context.path.join(regularRoot, "abcd.default");
        const snapDir = context.path.join(snapRoot, "efgh.default");
        const snapUniqueDir = context.path.join(snapRoot, "ijkl.default");
        for (const dir of [regularDir, snapDir, snapUniqueDir]) {
          yield* fileSystem.makeDirectory(dir, { recursive: true });
          yield* writeFirefoxCookieDatabase(context.path.join(dir, "cookies.sqlite"), 0, 0);
        }
        yield* fileSystem.writeFileString(
          context.path.join(regularRoot, "profiles.ini"),
          "[Profile0]\nName=Personal\nIsRelative=1\nPath=abcd.default\n",
        );
        yield* fileSystem.writeFileString(
          context.path.join(snapRoot, "profiles.ini"),
          [
            "[Profile0]\nName=Personal\nIsRelative=1\nPath=efgh.default\n",
            "[Profile1]\nName=Work\nIsRelative=1\nPath=ijkl.default\n",
          ].join("\n"),
        );

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          { directory: "abcd.default", name: "Personal", cookieCount: 0 },
          { directory: snapDir, name: "Personal (Snap)", cookieCount: 0 },
          { directory: snapUniqueDir, name: "Work", cookieCount: 0 },
        ]);
        assert.equal(
          yield* resolveCookieDatabase(firefox, context, "abcd.default"),
          context.path.join(regularDir, "cookies.sqlite"),
        );
        assert.equal(
          yield* resolveCookieDatabase(firefox, context, snapDir),
          context.path.join(snapDir, "cookies.sqlite"),
        );

        // An existing profile already named "Personal (Snap)" must not collide with the suffix.
        const regularLabelDir = context.path.join(regularRoot, "mnop.default");
        yield* fileSystem.makeDirectory(regularLabelDir, { recursive: true });
        yield* writeFirefoxCookieDatabase(
          context.path.join(regularLabelDir, "cookies.sqlite"),
          0,
          0,
        );
        yield* fileSystem.writeFileString(
          context.path.join(regularRoot, "profiles.ini"),
          [
            "[Profile0]\nName=Personal\nIsRelative=1\nPath=abcd.default\n",
            "[Profile1]\nName=Personal (Snap)\nIsRelative=1\nPath=mnop.default\n",
          ].join("\n"),
        );

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          { directory: "abcd.default", name: "Personal", cookieCount: 0 },
          { directory: "mnop.default", name: "Personal (Snap)", cookieCount: 0 },
          { directory: snapDir, name: "Personal (Snap, efgh.default)", cookieCount: 0 },
          { directory: snapUniqueDir, name: "Work", cookieCount: 0 },
        ]);

        // An absolute IsRelative=0 entry pointing to the Snap directory deduplicates cleanly.
        yield* fileSystem.writeFileString(
          context.path.join(regularRoot, "profiles.ini"),
          `[Profile0]\nName=Personal\nIsRelative=0\nPath=${snapDir}\n`,
        );
        yield* fileSystem.writeFileString(
          context.path.join(snapRoot, "profiles.ini"),
          "[Profile0]\nName=Personal\nIsRelative=1\nPath=efgh.default\n",
        );

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          { directory: snapDir, name: "Personal", cookieCount: 0 },
        ]);

        // HTML collapses consecutive spaces, so grouping and reserved labels must do the same.
        const spacedWorkDir = context.path.join(regularRoot, "qrst.default");
        const spacedSideDir = context.path.join(regularRoot, "uvwx.default");
        const snapSideDir = context.path.join(snapRoot, "yzab.default");
        for (const dir of [spacedWorkDir, spacedSideDir, snapSideDir]) {
          yield* fileSystem.makeDirectory(dir, { recursive: true });
          yield* writeFirefoxCookieDatabase(context.path.join(dir, "cookies.sqlite"), 0, 0);
        }
        yield* fileSystem.writeFileString(
          context.path.join(regularRoot, "profiles.ini"),
          [
            "[Profile0]\nName=Work\nIsRelative=1\nPath=abcd.default\n",
            "[Profile1]\nName=Work  (Snap)\nIsRelative=1\nPath=qrst.default\n",
            "[Profile2]\nName=Side  Project\nIsRelative=1\nPath=uvwx.default\n",
          ].join("\n"),
        );
        yield* fileSystem.writeFileString(
          context.path.join(snapRoot, "profiles.ini"),
          [
            "[Profile0]\nName=Work\nIsRelative=1\nPath=efgh.default\n",
            "[Profile1]\nName=Side Project\nIsRelative=1\nPath=yzab.default\n",
          ].join("\n"),
        );

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          { directory: "abcd.default", name: "Work", cookieCount: 0 },
          { directory: "qrst.default", name: "Work  (Snap)", cookieCount: 0 },
          { directory: "uvwx.default", name: "Side  Project", cookieCount: 0 },
          { directory: snapDir, name: "Work (Snap, efgh.default)", cookieCount: 0 },
          { directory: snapSideDir, name: "Side Project (Snap)", cookieCount: 0 },
        ]);

        // When every base candidate is taken, fall back to a numbered suffix that skips used names.
        const externalWorkDir = context.path.join(home, "data", "work");
        const dirA = context.path.join(regularRoot, "w1.default");
        const dirB = context.path.join(regularRoot, "w2.default");
        const dirC = context.path.join(regularRoot, "w3.default");
        const dirD = context.path.join(regularRoot, "w4.default");
        const dirE = context.path.join(regularRoot, "w5.default");
        for (const dir of [externalWorkDir, dirA, dirB, dirC, dirD, dirE]) {
          yield* fileSystem.makeDirectory(dir, { recursive: true });
          yield* writeFirefoxCookieDatabase(context.path.join(dir, "cookies.sqlite"), 0, 0);
        }
        yield* fileSystem.writeFileString(
          context.path.join(regularRoot, "profiles.ini"),
          [
            "[Profile0]\nName=Work\nIsRelative=1\nPath=w1.default\n",
            "[Profile1]\nName=Work (Snap)\nIsRelative=1\nPath=w2.default\n",
            "[Profile2]\nName=Work (Snap, work)\nIsRelative=1\nPath=w3.default\n",
            `[Profile3]\nName=Work (${externalWorkDir})\nIsRelative=1\nPath=w4.default\n`,
            "[Profile4]\nName=Work  (Snap  2)\nIsRelative=1\nPath=w5.default\n",
          ].join("\n"),
        );
        yield* fileSystem.writeFileString(
          context.path.join(snapRoot, "profiles.ini"),
          `[Profile0]\nName=Work\nIsRelative=0\nPath=${externalWorkDir}\n`,
        );

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          { directory: "w1.default", name: "Work", cookieCount: 0 },
          { directory: "w2.default", name: "Work (Snap)", cookieCount: 0 },
          { directory: "w3.default", name: "Work (Snap, work)", cookieCount: 0 },
          { directory: "w4.default", name: `Work (${externalWorkDir})`, cookieCount: 0 },
          { directory: "w5.default", name: "Work  (Snap  2)", cookieCount: 0 },
          { directory: externalWorkDir, name: "Work (Snap 3)", cookieCount: 0 },
        ]);

        // Zen alternate Linux roots also carry labels so colliding profile names stay distinct.
        const zen = BROWSER_IMPORT_SOURCES.find((source) => source.id === "zen")!;
        const zenConfigRoot = context.path.join(home, ".config", "zen");
        const zenLegacyRoot = context.path.join(home, ".zen");
        const zenFlatpakRoot = context.path.join(home, ".var", "app", "app.zen_browser.zen", "zen");
        const zenConfigDir = context.path.join(zenConfigRoot, "z1.default-release");
        const zenLegacyDir = context.path.join(zenLegacyRoot, "z2.default-release");
        const zenFlatpakDir = context.path.join(zenFlatpakRoot, "z3.default-release");
        for (const [root, dir, rel] of [
          [zenConfigRoot, zenConfigDir, "z1.default-release"],
          [zenLegacyRoot, zenLegacyDir, "z2.default-release"],
          [zenFlatpakRoot, zenFlatpakDir, "z3.default-release"],
        ] as const) {
          yield* fileSystem.makeDirectory(dir, { recursive: true });
          yield* writeFirefoxCookieDatabase(context.path.join(dir, "cookies.sqlite"), 0, 0);
          yield* fileSystem.writeFileString(
            context.path.join(root, "profiles.ini"),
            `[Profile0]\nName=Default (release)\nIsRelative=1\nPath=${rel}\n`,
          );
        }

        assert.deepEqual(yield* listSourceProfiles(zen, context), [
          { directory: "z1.default-release", name: "Default (release)", cookieCount: 0 },
          { directory: zenLegacyDir, name: "Default (release) (.zen)", cookieCount: 0 },
          { directory: zenFlatpakDir, name: "Default (release) (Flatpak)", cookieCount: 0 },
        ]);
      }),
    ),
  );
});

describe("listSourceProfiles Firefox fallback", () => {
  it.effect("counts only importable cookies for declared and fallback profiles", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-firefox-counts-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const root = firefox.userDataDirectory(context)!;
        const declaredDirectory = path.join(root, "Profiles", "declared.default");
        yield* fileSystem.makeDirectory(declaredDirectory, { recursive: true });
        yield* writeFirefoxCookieDatabase(path.join(declaredDirectory, "cookies.sqlite"), 2, 3);
        yield* fileSystem.writeFileString(
          path.join(root, "profiles.ini"),
          ["[Profile0]", "Name=Declared", "IsRelative=1", "Path=Profiles/declared.default"].join(
            "\n",
          ),
        );

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          {
            directory: path.join("Profiles", "declared.default"),
            name: "Declared",
            cookieCount: 2,
          },
        ]);

        yield* fileSystem.remove(path.join(root, "profiles.ini"));
        const fallbackDirectory = path.join(root, "Profiles", "fallback.default");
        yield* fileSystem.makeDirectory(fallbackDirectory, { recursive: true });
        yield* writeFirefoxCookieDatabase(path.join(fallbackDirectory, "cookies.sqlite"), 1, 4);

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          {
            directory: path.join("Profiles", "declared.default"),
            name: "declared.default",
            cookieCount: 2,
          },
          {
            directory: path.join("Profiles", "fallback.default"),
            name: "fallback.default",
            cookieCount: 1,
          },
        ]);
      }),
    ),
  );
});

describe("Safari profiles", () => {
  const safari = BROWSER_IMPORT_SOURCES.find((source) => source.id === "safari")!;
  const workUuid = "C561D071-67AD-4537-866F-54F65FB8E8DD";
  const otherUuid = "2875EB19-B938-4E38-BE92-5AE97C256BDD";

  const fixture = Effect.fnUntraced(function* () {
    const context = yield* withSourceHome();
    const fileSystem = yield* FileSystem.FileSystem;
    const root = safari.userDataDirectory(context)!;
    const library = context.path.dirname(root);
    yield* fileSystem.makeDirectory(root, { recursive: true });
    yield* fileSystem.writeFileString(context.path.join(root, "Cookies.binarycookies"), "default");
    const store = (uuid: string) =>
      context.path.join(library, "WebKit", "WebsiteDataStore", uuid.toLowerCase(), "Cookies");
    for (const uuid of [workUuid, otherUuid]) {
      yield* fileSystem.makeDirectory(store(uuid), { recursive: true });
      yield* fileSystem.writeFileString(
        context.path.join(store(uuid), "Cookies.binarycookies"),
        uuid,
      );
    }
    yield* fileSystem.makeDirectory(context.path.join(library, "Safari"), { recursive: true });
    const metadata = context.path.join(library, "Safari", "SafariTabs.db");
    return { context, root, store, metadata };
  });

  it.effect("discovers named profiles and resolves only the selected profile's cookies", () =>
    run(
      Effect.gen(function* () {
        const { context, root, store, metadata } = yield* fixture();
        yield* Effect.sync(() => {
          const database = new NodeSqlite.DatabaseSync(metadata);
          try {
            database.exec(`CREATE TABLE bookmarks (
            title TEXT, external_uuid TEXT, parent INTEGER DEFAULT 0,
            type INTEGER DEFAULT 1, subtype INTEGER DEFAULT 2,
            deleted INTEGER DEFAULT 0, order_index INTEGER DEFAULT 0
          )`);
            const insert = database.prepare(
              "INSERT INTO bookmarks (title, external_uuid, deleted) VALUES (?, ?, ?)",
            );
            insert.run("", "DefaultProfile", 0);
            insert.run("Ping", workUuid, 0);
            insert.run("Deleted", otherUuid, 1);
            insert.run("Unsafe", "../../outside", 0);
            database.exec(
              "INSERT INTO bookmarks (title, external_uuid, subtype) VALUES ('Tab group', 'group', 1)",
            );
          } finally {
            database.close();
          }
        });
        const profiles = yield* listSourceProfiles(safari, context);
        assert.deepEqual(profiles, [
          { directory: ".", name: "Personal" },
          { directory: store(workUuid), name: "Ping" },
        ]);
        assert.strictEqual(
          yield* resolveCookieDatabase(safari, context, "."),
          context.path.join(root, "Cookies.binarycookies"),
        );
        const selected = yield* resolveCookieDatabase(safari, context, profiles[1]!.directory);
        assert.strictEqual(selected, context.path.join(store(workUuid), "Cookies.binarycookies"));
        const fileSystem = yield* FileSystem.FileSystem;
        assert.strictEqual(yield* fileSystem.readFileString(selected!), workUuid);
        yield* fileSystem.remove(selected!);
        assert.isUndefined(yield* resolveCookieDatabase(safari, context, profiles[1]!.directory));
        assert.deepEqual(yield* listSourceProfiles(safari, context), profiles);
      }),
    ),
  );
});
