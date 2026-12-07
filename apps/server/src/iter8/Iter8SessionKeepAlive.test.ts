// @effect-diagnostics nodeBuiltinImport:off - the fixtures exercise the actual SQLite store format.
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type OrchestrationV2ProviderRef, ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { systemError } from "effect/PlatformError";
import { vi } from "vite-plus/test";

import * as ProviderSessionKeepAlive from "../orchestration-v2/ProviderSessionKeepAlive.ts";
import * as Iter8SessionKeepAlive from "./Iter8SessionKeepAlive.ts";

vi.mock("node:sqlite", { spy: true });

const claude = {
  driver: ProviderDriverKind.make("claudeAgent"),
  nativeId: "claude-session",
  strength: "strong",
} satisfies OrchestrationV2ProviderRef;

const codex = { ...claude, driver: ProviderDriverKind.make("codex") };

const tempHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-i8-keep-alive-" });

  const addStore = (
    name = ".iter8",
    options: {
      readonly label?: string;
      readonly goneReason?: string;
      readonly attachment?: "absent" | "detached";
    } = {},
  ) =>
    Effect.gen(function* () {
      const directory = path.join(home, name);
      yield* fs.makeDirectory(directory);
      const dbPath = path.join(directory, "iter8.db");
      using db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE owners (id TEXT PRIMARY KEY, label TEXT NOT NULL, gone_reason TEXT);
        CREATE TABLE pages (owner_id TEXT REFERENCES owners(id));
      `);
      db.prepare("INSERT INTO owners VALUES (?, ?, ?)").run(
        "owner-1",
        options.label ?? "claude-session",
        options.goneReason ?? null,
      );
      if (options.attachment !== "absent") {
        db.prepare("INSERT INTO pages VALUES (?)").run(
          options.attachment === "detached" ? null : "owner-1",
        );
      }
      return dbPath;
    });

  const keepAliveLayer = (environment: NodeJS.ProcessEnv = {}, fileSystem = fs) =>
    Iter8SessionKeepAlive.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, environment),
          Layer.succeed(FileSystem.FileSystem, fileSystem),
          Layer.succeed(Path.Path, path),
        ),
      ),
    );

  return { fs, path, home, addStore, keepAliveLayer };
});

const holdReason = (nativeThreads: ReadonlyArray<OrchestrationV2ProviderRef> = [claude]) =>
  ProviderSessionKeepAlive.ProviderSessionKeepAlive.use((service) =>
    service.holdReason({ nativeThreads }),
  );

const observeDatabaseOpens = () => vi.mocked(NodeSqlite.DatabaseSync).mockClear();

const captureWarnings = () => {
  const warnings: Array<unknown> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  return { warnings, logger };
};

it.layer(NodeServices.layer)("iter8 session keep-alive", (it) => {
  it.effect("holds a Claude session with a live owner and an attached page", () =>
    Effect.gen(function* () {
      const { addStore, keepAliveLayer } = yield* tempHome();
      yield* addStore();
      expect(yield* holdReason().pipe(Effect.provide(keepAliveLayer()))).toBe("iter8 review page");
    }),
  );

  it.effect.each([
    { name: "gone", options: { goneReason: "exited" } },
    { name: "without a page", options: { attachment: "absent" } },
    { name: "detached from its page", options: { attachment: "detached" } },
    { name: "labelled with a different id", options: { label: "claude-session-other" } },
  ] as const)("releases the session when the owner is $name", ({ options }) =>
    Effect.gen(function* () {
      const { addStore, keepAliveLayer } = yield* tempHome();
      yield* addStore(".iter8", options);
      expect(yield* holdReason().pipe(Effect.provide(keepAliveLayer()))).toBeNull();
    }),
  );

  it.effect("releases a Claude ref with a null native id", () =>
    Effect.gen(function* () {
      const { addStore, keepAliveLayer } = yield* tempHome();
      yield* addStore(".iter8", { label: "null" });
      const result = yield* holdReason([{ ...claude, nativeId: null }]).pipe(
        Effect.provide(keepAliveLayer()),
      );
      expect(result).toBeNull();
    }),
  );

  it.effect.each([
    { name: "only a non-Claude ref", nativeThreads: [codex] },
    { name: "no native refs", nativeThreads: [] },
  ])("skips discovery and database reads with $name", ({ nativeThreads }) =>
    Effect.gen(function* () {
      const { fs, addStore, keepAliveLayer } = yield* tempHome();
      yield* addStore();
      const readDirectory = vi.fn(fs.readDirectory);
      const exists = vi.fn(fs.exists);
      const open = observeDatabaseOpens();
      const result = yield* holdReason(nativeThreads).pipe(
        Effect.provide(keepAliveLayer({}, { ...fs, readDirectory, exists })),
      );
      expect(result).toBeNull();
      expect(readDirectory).not.toHaveBeenCalled();
      expect(exists).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    }),
  );

  it.effect("uses a later matching Claude ref but never matches a non-Claude ref", () =>
    Effect.gen(function* () {
      const { addStore, keepAliveLayer } = yield* tempHome();
      yield* addStore();
      const otherClaude = { ...claude, nativeId: "other-session" };
      yield* Effect.gen(function* () {
        expect(yield* holdReason([codex, otherClaude])).toBeNull();
        expect(yield* holdReason([codex, otherClaude, claude, claude])).toBe("iter8 review page");
      }).pipe(Effect.provide(keepAliveLayer()));
    }),
  );

  it.effect("reads the second home after a readable first home has no match", () =>
    Effect.gen(function* () {
      const { addStore, keepAliveLayer } = yield* tempHome();
      const primary = yield* addStore(".iter8", { label: "unrelated" });
      const secondary = yield* addStore(".iter8-dev");
      const open = observeDatabaseOpens();
      expect(yield* holdReason().pipe(Effect.provide(keepAliveLayer()))).toBe("iter8 review page");
      expect(open.mock.calls.map(([dbPath]) => dbPath)).toEqual([primary, secondary]);
    }),
  );

  it.effect("stops reading homes after the first match, starting with ITER8_HOME", () =>
    Effect.gen(function* () {
      const { home, path, addStore, keepAliveLayer } = yield* tempHome();
      const override = yield* addStore("custom");
      yield* addStore(".iter8");
      yield* addStore(".iter8-dev");
      const open = observeDatabaseOpens();
      const result = yield* holdReason().pipe(
        Effect.provide(keepAliveLayer({ ITER8_HOME: path.join(home, "custom") })),
      );
      expect(result).toBe("iter8 review page");
      expect(open.mock.calls.map(([dbPath]) => dbPath)).toEqual([override]);
    }),
  );

  it.effect.each([
    { name: "missing", laterStore: false, expected: null },
    { name: "missing", laterStore: true, expected: "iter8 review page" },
    { name: "unreadable", laterStore: false, expected: null },
    { name: "unreadable", laterStore: true, expected: "iter8 review page" },
  ])("skips a $name primary database with later store $laterStore", (testCase) =>
    Effect.gen(function* () {
      const { fs, home, path, addStore, keepAliveLayer } = yield* tempHome();
      const unreadable = testCase.name === "unreadable";
      const primary = path.join(home, ".iter8", "iter8.db");
      const expectedReads: Array<string> = [];
      if (unreadable) {
        yield* fs.makeDirectory(path.dirname(primary));
        yield* fs.writeFileString(primary, "not a SQLite database");
        expectedReads.push(primary);
      }
      if (testCase.laterStore) expectedReads.push(yield* addStore(".iter8-dev"));
      const { warnings, logger } = captureWarnings();
      const open = observeDatabaseOpens();
      const result = yield* holdReason().pipe(
        Effect.provide(keepAliveLayer()),
        Effect.withLogger(logger),
      );
      expect(result).toBe(testCase.expected);
      expect(open.mock.calls.map(([dbPath]) => dbPath)).toEqual(expectedReads);
      if (!unreadable) expect(warnings).toEqual([]);
    }),
  );

  it.effect("continues to the next home when it cannot check the first database path", () =>
    Effect.gen(function* () {
      const { fs, addStore, keepAliveLayer } = yield* tempHome();
      const primary = yield* addStore(".iter8");
      const secondary = yield* addStore(".iter8-dev");
      const fileSystem = {
        ...fs,
        exists: (dbPath: string) =>
          dbPath === primary
            ? Effect.fail(
                systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "exists" }),
              )
            : fs.exists(dbPath),
      };
      const open = observeDatabaseOpens();
      const result = yield* holdReason().pipe(Effect.provide(keepAliveLayer({}, fileSystem)));
      expect(result).toBe("iter8 review page");
      expect(open.mock.calls.map(([dbPath]) => dbPath)).toEqual([secondary]);
    }),
  );

  it.effect("returns null when discovery defects", () =>
    Effect.gen(function* () {
      const { fs, addStore, keepAliveLayer } = yield* tempHome();
      yield* addStore();
      const fileSystem = { ...fs, readDirectory: () => Effect.die("discovery failed") };
      expect(yield* holdReason().pipe(Effect.provide(keepAliveLayer({}, fileSystem)))).toBeNull();
    }),
  );

  it.effect("checks the current attachment on overlapping and later calls", () =>
    Effect.gen(function* () {
      const { addStore, keepAliveLayer } = yield* tempHome();
      const dbPath = yield* addStore();
      yield* Effect.gen(function* () {
        expect(yield* Effect.all([holdReason(), holdReason([codex])], { concurrency: 2 })).toEqual([
          "iter8 review page",
          null,
        ]);
        using db = new NodeSqlite.DatabaseSync(dbPath);
        db.exec("UPDATE pages SET owner_id = NULL");
        expect(yield* holdReason()).toBeNull();
        db.exec("UPDATE pages SET owner_id = 'owner-1'");
        expect(yield* holdReason()).toBe("iter8 review page");
      }).pipe(Effect.provide(keepAliveLayer()));
    }),
  );

  it.effect("makes the reason available from an optional lookup during layer construction", () =>
    Effect.gen(function* () {
      const { addStore, keepAliveLayer } = yield* tempHome();
      yield* addStore();
      const consumer = Layer.effectDiscard(
        Effect.gen(function* () {
          const service = yield* Effect.serviceOption(
            ProviderSessionKeepAlive.ProviderSessionKeepAlive,
          );
          const reason = yield* Option.getOrThrow(service).holdReason({ nativeThreads: [claude] });
          expect(reason).toBe("iter8 review page");
        }),
      ).pipe(Layer.provide(Layer.empty));
      yield* Layer.build(consumer.pipe(Layer.provide(keepAliveLayer())));
    }),
  );
});
