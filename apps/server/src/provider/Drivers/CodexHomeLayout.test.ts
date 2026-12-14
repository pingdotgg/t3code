import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { CodexSettings } from "@t3tools/contracts";
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeSqliteConflictError,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "./CodexHomeLayout.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
const decodeCodexSettingsValue = Schema.decodeSync(CodexSettings);

const decodeCodexSettings = (input: {
  readonly enabled?: boolean;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly customModels?: readonly string[];
  readonly binaryPath?: string;
}): CodexSettings => decodeCodexSettingsValue(input);

const makeTempDir = Effect.fn("CodexHomeLayout.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("CodexHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  describe("resolveCodexHomeLayout", () => {
    it.effect("uses the shared home for continuation and the shadow home for runtime", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        expect(layout).toMatchObject({
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${sharedHome}`,
        });
      }),
    );
  });

  describe("materializeCodexShadowHome", () => {
    it.effect.skipIf(!symlinksSupported)(
      "materializes a shadow home with shared state links and private auth",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(
            path.join(sharedHome, "models_cache.json"),
            '{"models":["shared"]}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
          yield* writeTextFile(path.join(sharedHome, "auth.lock"), "");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* writeTextFile(path.join(shadowHome, "auth.lock"), "");
          yield* fileSystem.symlink(
            path.join(sharedHome, "models_cache.json"),
            path.join(shadowHome, "models_cache.json"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const sessionsTarget = yield* fileSystem.readLink(path.join(shadowHome, "sessions"));
          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const mcpOauthLocksTarget = yield* fileSystem.readLink(
            path.join(shadowHome, "mcp-oauth-locks"),
          );
          const modelsCacheExists = yield* fileSystem.exists(
            path.join(shadowHome, "models_cache.json"),
          );
          const authLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.json"))
            .pipe(Effect.result);
          const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));
          const authLockLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.lock"))
            .pipe(Effect.result);

          expect(sessionsTarget).toBe(path.join(sharedHome, "sessions"));
          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(mcpOauthLocksTarget).toBe(path.join(sharedHome, "mcp-oauth-locks"));
          expect(modelsCacheExists).toBe(false);
          expect(authLinkResult._tag).toBe("Failure");
          expect(authContents).toContain("shadow");
          expect(authLockLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps lazily created SQLite databases, sidecars and maintenance locks in their own homes",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* makeTempDir("t3code-codex-shared-");
          const shadowHomePath = yield* makeTempDir("t3code-codex-shadow-");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath, shadowHomePath }),
          );
          yield* writeTextFile(path.join(homePath, "state_5.sqlite"), "shared");
          yield* writeTextFile(path.join(homePath, "Auth.json"), '{"id":"a"}');
          yield* materializeCodexShadowHome(layout);
          expect(yield* fs.exists(path.join(shadowHomePath, "state_5.sqlite"))).toBe(false);
          expect(yield* fs.exists(path.join(shadowHomePath, "Auth.json"))).toBe(false);

          const name = "turn_metadata_1.sqlite";
          using shared = new NodeSqlite.DatabaseSync(path.join(homePath, name));
          using shadow = new NodeSqlite.DatabaseSync(path.join(shadowHomePath, name));
          const accounts = [
            { home: homePath, db: shared, id: "a" },
            { home: shadowHomePath, db: shadow, id: "b" },
          ];
          for (const { home, db, id } of accounts) {
            yield* writeTextFile(path.join(home, "auth.json"), JSON.stringify({ id }));
            yield* writeTextFile(path.join(home, ".sqlite-maintenance.lock"), id);
            db.exec("PRAGMA journal_mode=WAL; CREATE TABLE turns (owner TEXT)");
            db.prepare("INSERT INTO turns VALUES (?)").run(id);
          }
          yield* materializeCodexShadowHome(layout);
          yield* materializeCodexShadowHome(layout);
          for (const { home, id } of accounts) {
            expect(yield* fs.readFileString(path.join(home, "auth.json"))).toBe(
              JSON.stringify({ id }),
            );
            expect(yield* fs.readFileString(path.join(home, ".sqlite-maintenance.lock"))).toBe(id);
            const file = path.join(home, name);
            for (const suffix of ["", "-wal", "-shm"]) {
              expect((yield* fs.lstat(file + suffix)).type).toBe("File");
            }
            using reader = new NodeSqlite.DatabaseSync(file, { readOnly: true });
            expect(reader.prepare("SELECT owner FROM turns").all()).toEqual([{ owner: id }]);
          }
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "stops before opening a legacy database link that would split the WAL",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* makeTempDir("t3code-codex-shared-");
          const root = yield* makeTempDir("t3code-codex-shadow-");
          const shadowHomePath = path.join(root, "shadow");
          yield* fs.makeDirectory(shadowHomePath);
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath, shadowHomePath }),
          );
          const shared = path.join(homePath, "state_5.sqlite");
          const link = path.join(shadowHomePath, "state_5.sqlite");
          using db = new NodeSqlite.DatabaseSync(shared);
          db.exec("PRAGMA journal_mode=WAL; CREATE TABLE turns (owner TEXT)");
          yield* fs.symlink(shared, link);

          const setup = materializeCodexShadowHome(layout);
          const windows = yield* setup.pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.flip,
          );
          expect(windows).toBeInstanceOf(CodexShadowHomeSqliteConflictError);
          yield* setup.pipe(Effect.provideService(HostProcess.Platform, "linux"));

          const wal = yield* fs.readFile(shared + "-wal");
          yield* fs.writeFile(link + "-wal", wal);
          yield* fs.copyFile(shared + "-shm", link + "-shm");
          const mixed = yield* setup.pipe(Effect.flip);
          expect(mixed).toBeInstanceOf(CodexShadowHomeSqliteConflictError);
          expect(mixed.message).toContain(shadowHomePath);
          expect(mixed.message).toContain(homePath);

          db.close();
          const saved = path.join(root, "shadow.saved");
          yield* fs.rename(shadowHomePath, saved);
          yield* setup;
          using fresh = new NodeSqlite.DatabaseSync(link);
          fresh.exec("PRAGMA journal_mode=WAL; CREATE TABLE turns (owner TEXT)");
          yield* setup;
          expect((yield* fs.lstat(link)).type).toBe("File");
          const old = path.join(saved, "state_5.sqlite");
          expect(yield* fs.readLink(old)).toBe(shared);
          expect(yield* fs.readFile(old + "-wal")).toEqual(wal);
          expect((yield* fs.lstat(old + "-shm")).type).toBe("File");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "shares the POSIX lock until a legacy database retires and keeps its empty links out of the next database",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* makeTempDir("t3code-codex-shared-");
          const shadowHomePath = yield* makeTempDir("t3code-codex-shadow-");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath, shadowHomePath }),
          );
          const setup = materializeCodexShadowHome(layout).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          const shared = path.join(homePath, "logs_1.sqlite");
          const shadow = path.join(shadowHomePath, "logs_1.sqlite");
          const lock = ".sqlite-maintenance.lock";
          yield* fs.writeFileString(shared, "retired");
          yield* fs.symlink(shared, shadow);
          yield* setup;
          expect(yield* fs.readLink(path.join(shadowHomePath, lock))).toBe(
            path.join(homePath, lock),
          );

          yield* fs.remove(shared);
          yield* fs.symlink(shared + "-wal", shadow + "-wal");
          yield* setup;
          using local = new NodeSqlite.DatabaseSync(shadow);
          local.exec("PRAGMA journal_mode=WAL; CREATE TABLE logs (id INTEGER)");
          yield* setup;
          expect((yield* fs.lstat(shadow)).type).toBe("File");
          expect((yield* fs.lstat(shadow + "-wal")).type).toBe("File");
          expect(yield* fs.exists(shared)).toBe(false);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps existing shared backups intact when Codex moves a damaged shadow database",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* makeTempDir("t3code-codex-shared-");
          const shadowHomePath = yield* makeTempDir("t3code-codex-shadow-");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath, shadowHomePath }),
          );
          const shared = path.join(homePath, "db-backups");
          const local = path.join(shadowHomePath, "db-backups");
          const damaged = path.join(shadowHomePath, "state_5.sqlite");
          yield* writeTextFile(path.join(shared, "saved.sqlite"), "shared");
          yield* fs.symlink(shared, local);
          yield* writeTextFile(damaged, "damaged");

          if (yield* HostProcess.isWindows) {
            const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);
            expect(error).toBeInstanceOf(CodexShadowHomeSqliteConflictError);
            expect(yield* fs.readLink(local)).toBe(shared);
          } else {
            yield* materializeCodexShadowHome(layout);
            yield* fs.rename(damaged, path.join(local, "state_5.sqlite"));
            yield* materializeCodexShadowHome(layout);
            expect((yield* fs.lstat(local)).type).toBe("Directory");
            expect(yield* fs.readFileString(path.join(local, "state_5.sqlite"))).toBe("damaged");
          }
          expect(yield* fs.readDirectory(shared)).toEqual(["saved.sqlite"]);
          expect(yield* fs.readFileString(path.join(shared, "saved.sqlite"))).toBe("shared");
        }),
    );

    it.effect("preserves a rollback journal when the shadow database is missing", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* makeTempDir("t3code-codex-shared-");
        const shadowHomePath = yield* makeTempDir("t3code-codex-shadow-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath, shadowHomePath }),
        );
        const name = "state_5.sqlite";
        using db = new NodeSqlite.DatabaseSync(path.join(homePath, name));
        db.exec(
          "PRAGMA journal_mode=DELETE; CREATE TABLE turns (id INTEGER); BEGIN; INSERT INTO turns VALUES (1)",
        );
        const journal = yield* fs.readFile(path.join(homePath, name + "-journal"));
        const orphan = path.join(shadowHomePath, name + "-journal");
        yield* fs.writeFile(orphan, journal);

        const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);
        expect(error).toBeInstanceOf(CodexShadowHomeSqliteConflictError);
        expect(yield* fs.exists(path.join(shadowHomePath, name))).toBe(false);
        expect(yield* fs.readFile(orphan)).toEqual(journal);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "accepts Codex-created shadow-local runtime directories",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "log"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "memories"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "tmp"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* fileSystem.makeDirectory(path.join(shadowHome, "log"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "memories"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "tmp"), { recursive: true });

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const logLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "log"))
            .pipe(Effect.result);
          const memoriesLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "memories"))
            .pipe(Effect.result);
          const tmpLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "tmp"))
            .pipe(Effect.result);

          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(logLinkResult._tag).toBe("Failure");
          expect(memoriesLinkResult._tag).toBe("Failure");
          expect(tmpLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect("rejects shadow homes that point at the shared home", () =>
      Effect.gen(function* () {
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: sharedHome,
          }),
        );

        const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

        expect(error).toBeInstanceOf(CodexShadowHomePathConflictError);
        expect(error).toMatchObject({
          sharedHomePath: sharedHome,
          effectiveHomePath: sharedHome,
        });
        expect(error.message).toBe(
          `Codex shadow home path '${sharedHome}' must be separate from and cannot contain the shared home path '${sharedHome}'.`,
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects shared entries that already exist in the shadow home as real files",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "local"\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

          expect(error).toBeInstanceOf(CodexShadowHomeEntryConflictError);
          expect(error).toMatchObject({
            sharedHomePath: sharedHome,
            effectiveHomePath: shadowHome,
            entryName: "config.toml",
            linkPath: path.join(shadowHome, "config.toml"),
            targetPath: path.join(sharedHome, "config.toml"),
          });
          expect(error.message).toContain(
            `Cannot create Codex shadow home entry 'config.toml' because '${path.join(shadowHome, "config.toml")}' already exists and is not a symlink.`,
          );
        }),
    );
  });
});
