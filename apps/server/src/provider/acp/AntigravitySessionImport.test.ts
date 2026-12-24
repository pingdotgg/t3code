import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  AntigravitySessionImportError,
  importAntigravitySessionState,
} from "./AntigravitySessionImport.ts";

const conversationId = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const providerInstanceId = ProviderInstanceId.make("antigravity");

const writeNativeState = (databasePath: string, value: string) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(databasePath);
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS native_state (value TEXT NOT NULL); DELETE FROM native_state;",
      );
      database.prepare("INSERT INTO native_state VALUES (?)").run(value);
    } finally {
      database.close();
    }
  });

const readNativeState = (databasePath: string) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      const row = database.prepare("SELECT value FROM native_state").get() as
        | { value: string }
        | undefined;
      return row?.value;
    } finally {
      database.close();
    }
  });

const makeFixture = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-import-" }));
  const sourceStore = path.join(root, "source");
  const transcriptPath = path.join(
    sourceStore,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  const sourceDatabase = path.join(sourceStore, "conversations", `${conversationId}.db`);
  yield* fs.makeDirectory(path.dirname(transcriptPath), { recursive: true });
  yield* fs.writeFileString(transcriptPath, "{}\n");
  yield* fs.makeDirectory(path.dirname(sourceDatabase), { recursive: true });
  yield* writeNativeState(sourceDatabase, "previous snapshot");

  const stateDir = path.join(root, "state");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const directories = yield* resolveAntigravityInstanceDirectories(stateDir, providerInstanceId);
  const acpDirectory = path.join(directories.profile, "antigravity-acp");
  const destinationDatabase = path.join(acpDirectory, "conversations", `${conversationId}.db`);
  const destinationBrain = path.join(acpDirectory, "brain", conversationId);
  const importState = (refreshExisting: boolean) =>
    importAntigravitySessionState({
      stateDir,
      providerInstanceId,
      conversationId,
      sourceFilePath: transcriptPath,
      refreshExisting,
    });

  expect(yield* importState(false)).toEqual({ status: "copied" });
  expect(yield* readNativeState(destinationDatabase)).toBe("previous snapshot");
  yield* writeNativeState(sourceDatabase, "refreshed snapshot");

  return { acpDirectory, destinationBrain, destinationDatabase, importState };
});

it.effect("refresh replaces the snapshot and leaves no previous copy behind", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* makeFixture();

    expect(yield* fixture.importState(true)).toEqual({ status: "refreshed" });
    expect(yield* readNativeState(fixture.destinationDatabase)).toBe("refreshed snapshot");
    const leftovers = (yield* fs.readDirectory(fixture.acpDirectory)).filter((entry) =>
      entry.startsWith(".import-"),
    );
    expect(leftovers).toEqual([]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect("a failed rollback restore preserves the previous snapshot and names it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* makeFixture();

    // Fail the install after the previous snapshot was moved aside, then
    // fail restoring the previous database: the only copy of the prior
    // state must survive outside the staging scope.
    const failingFs = {
      ...fs,
      rename: (from: string, to: string) => {
        const installBrain =
          from.includes(`${path.sep}.import-${conversationId}-`) &&
          from.endsWith(path.join("brain", conversationId)) &&
          to === fixture.destinationBrain;
        const restoreDatabase = from.includes("previous") && to === fixture.destinationDatabase;
        return installBrain || restoreDatabase
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: from,
              }),
            )
          : fs.rename(from, to);
      },
    };
    const exit = yield* fixture
      .importState(true)
      .pipe(Effect.provideService(FileSystem.FileSystem, failingFs), Effect.exit);

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(AntigravitySessionImportError);
    if (!(error instanceof AntigravitySessionImportError)) return;
    // The path is named once, in the message, and the cause chains the
    // original install failure together with the restore failure.
    expect(error.message.split(error.path)).toHaveLength(2);
    expect(error.cause).toBeInstanceOf(AggregateError);
    if (error.cause instanceof AggregateError) {
      expect(error.cause.errors.length).toBeGreaterThanOrEqual(2);
    }
    const preservedDatabase = path.join(error.path, `${conversationId}.db`);
    expect(yield* fs.exists(preservedDatabase)).toBe(true);
    expect(yield* readNativeState(preservedDatabase)).toBe("previous snapshot");
    // The brain restore succeeded, the created database was rolled back,
    // and only the preserved previous directory remains of the staging.
    expect(yield* fs.exists(fixture.destinationBrain)).toBe(true);
    expect(yield* fs.exists(fixture.destinationDatabase)).toBe(false);
    const leftovers = (yield* fs.readDirectory(fixture.acpDirectory)).filter((entry) =>
      entry.startsWith(".import-"),
    );
    expect(leftovers).toEqual([path.basename(error.path)]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect("a defect mid-rollback still preserves the previous snapshot and names it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* makeFixture();

    const failingFs = {
      ...fs,
      rename: (from: string, to: string) => {
        const installBrain =
          from.includes(`${path.sep}.import-${conversationId}-`) &&
          from.endsWith(path.join("brain", conversationId)) &&
          to === fixture.destinationBrain;
        const restoreDatabase = from.includes("previous") && to === fixture.destinationDatabase;
        if (restoreDatabase) return Effect.die(new Error("restore defect"));
        return installBrain
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: from,
              }),
            )
          : fs.rename(from, to);
      },
    };
    const exit = yield* fixture
      .importState(true)
      .pipe(Effect.provideService(FileSystem.FileSystem, failingFs), Effect.exit);

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(AntigravitySessionImportError);
    if (!(error instanceof AntigravitySessionImportError)) return;
    expect(error.message.split(error.path)).toHaveLength(2);
    const preservedDatabase = path.join(error.path, `${conversationId}.db`);
    expect(yield* readNativeState(preservedDatabase)).toBe("previous snapshot");
    const leftovers = (yield* fs.readDirectory(fixture.acpDirectory)).filter((entry) =>
      entry.startsWith(".import-"),
    );
    expect(leftovers).toEqual([path.basename(error.path)]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect("a removal failure with a successful restore claims no preserved snapshot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* makeFixture();

    // Fail the install, then fail removing the created database during
    // rollback. Restoring the previous database renames over it, so the
    // previous state is back in place: the original install failure is
    // reported and no preserved directory is left behind.
    const failingFs = {
      ...fs,
      rename: (from: string, to: string) => {
        const installBrain =
          from.includes(`${path.sep}.import-${conversationId}-`) &&
          from.endsWith(path.join("brain", conversationId)) &&
          to === fixture.destinationBrain;
        return installBrain
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: from,
              }),
            )
          : fs.rename(from, to);
      },
      remove: (target: string, options?: { readonly recursive?: boolean }) =>
        target === fixture.destinationDatabase
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: target,
              }),
            )
          : fs.remove(target, options),
    };
    const exit = yield* fixture
      .importState(true)
      .pipe(Effect.provideService(FileSystem.FileSystem, failingFs), Effect.exit);

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).not.toBeInstanceOf(AntigravitySessionImportError);
    expect(yield* readNativeState(fixture.destinationDatabase)).toBe("previous snapshot");
    expect(yield* fs.exists(fixture.destinationBrain)).toBe(true);
    const leftovers = (yield* fs.readDirectory(fixture.acpDirectory)).filter((entry) =>
      entry.startsWith(".import-"),
    );
    expect(leftovers).toEqual([]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect("a removal failure without a previous snapshot reports the install failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* makeFixture();
    yield* fs.remove(fixture.destinationDatabase, { force: true });
    yield* fs.remove(fixture.destinationBrain, { recursive: true, force: true });

    const failingFs = {
      ...fs,
      rename: (from: string, to: string) => {
        const installBrain =
          from.includes(`${path.sep}.import-${conversationId}-`) &&
          from.endsWith(path.join("brain", conversationId)) &&
          to === fixture.destinationBrain;
        return installBrain
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: from,
              }),
            )
          : fs.rename(from, to);
      },
      remove: (target: string, options?: { readonly recursive?: boolean }) =>
        target === fixture.destinationDatabase
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: target,
              }),
            )
          : fs.remove(target, options),
    };
    const exit = yield* fixture
      .importState(true)
      .pipe(Effect.provideService(FileSystem.FileSystem, failingFs), Effect.exit);

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).not.toBeInstanceOf(AntigravitySessionImportError);
    // The created database could not be removed, but no preserved
    // snapshot directory is invented or leaked.
    expect(yield* fs.exists(fixture.destinationDatabase)).toBe(true);
    const leftovers = (yield* fs.readDirectory(fixture.acpDirectory)).filter((entry) =>
      entry.startsWith(".import-"),
    );
    expect(leftovers).toEqual([]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect("a successful refresh removes superseded preserved snapshots of this conversation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* makeFixture();
    const stale = path.join(fixture.acpDirectory, `.import-previous-${conversationId}-stale`);
    const otherConversation = path.join(
      fixture.acpDirectory,
      ".import-previous-00000000-0000-4000-8000-000000000000-keep",
    );
    yield* fs.makeDirectory(stale, { recursive: true });
    yield* fs.writeFileString(path.join(stale, "leftover"), "old");
    yield* fs.makeDirectory(otherConversation, { recursive: true });

    expect(yield* fixture.importState(true)).toEqual({ status: "refreshed" });
    expect(yield* fs.exists(stale)).toBe(false);
    expect(yield* fs.exists(otherConversation)).toBe(true);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);
