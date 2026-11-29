import { SlackTs } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SlackLocalState from "./SlackLocalState.ts";

const older = SlackTs.make("9.999999");
const newer = SlackTs.make("10.000000");
const firstMessage = "C01@9.999999";
const secondMessage = "C01@10.000000";
const cursor = { lastEventId: "event-2", lastFrameAt: 100 };
const thirtyDays = 2_592_000_000;

const tempDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3-slack-state-" });
});

const makeOnDisk = (directory: string) =>
  SlackLocalState.make.pipe(Effect.provide(KeyValueStore.layerFileSystem(directory)));

const withWarningCapture = (warnings: string[]) =>
  Logger.layer(
    [
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message));
      }),
    ],
    { mergeWithExisting: false },
  );

const unavailable = new KeyValueStore.KeyValueStoreError({
  method: "test",
  message: "storage unavailable",
});

it.layer(NodeServices.layer)("Slack local state on disk", (it) => {
  it.effect("starts empty and restores all three documents from the state directory", () => {
    const warnings: string[] = [];
    return Effect.gen(function* () {
      const root = yield* tempDirectory;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const openStore = SlackLocalState.SlackLocalState.pipe(
        Effect.provide(
          SlackLocalState.layer.pipe(Layer.provide(ServerConfig.layerTest(root, root))),
        ),
      );
      const first = yield* openStore;
      assert.isUndefined(yield* first.seenTs("C01"));
      assert.isFalse(yield* first.isDismissed(firstMessage));
      assert.isUndefined(yield* first.streamCursor);

      const zero = SlackTs.make("0.000000");
      const max = SlackTs.make("999999999999.999999");
      const threadKey = "C01/9.999999";
      yield* TestClock.setTime(0);
      yield* first.markSeen("C01", zero);
      yield* first.markSeen(threadKey, max);
      yield* first.dismiss(firstMessage);
      yield* TestClock.setTime(1);
      yield* first.dismiss(secondMessage);
      yield* first.saveStreamCursor({ lastEventId: "previous", lastFrameAt: 101 });
      yield* first.saveStreamCursor(cursor);

      const restarted = yield* openStore;
      assert.strictEqual(yield* restarted.seenTs("C01"), zero);
      assert.strictEqual(yield* restarted.seenTs(threadKey), max);
      assert.isTrue(yield* restarted.isDismissed(firstMessage));
      assert.isTrue(yield* restarted.isDismissed(secondMessage));
      assert.deepStrictEqual(yield* restarted.streamCursor, cursor);

      const directory = path.join(root, "userdata", "slack");
      assert.deepStrictEqual((yield* fs.readDirectory(directory)).toSorted(), [
        "cursor",
        "dismissed",
        "seen",
      ]);
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(path.join(directory, "seen"))), {
        C01: "0.000000",
        "C01/9.999999": "999999999999.999999",
      });
      assert.deepStrictEqual(
        JSON.parse(yield* fs.readFileString(path.join(directory, "dismissed"))),
        { "C01@9.999999": 0, "C01@10.000000": 1 },
      );
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(path.join(directory, "cursor"))), {
        lastEventId: "event-2",
        lastFrameAt: 100,
      });
      assert.deepStrictEqual(warnings, []);
    }).pipe(Effect.provide(withWarningCapture(warnings)));
  });

  it.effect.each([undefined, ""])(
    "restores a cursor with event ID %j and epoch zero",
    (lastEventId) =>
      Effect.gen(function* () {
        const directory = yield* tempDirectory;
        const first = yield* makeOnDisk(directory);
        yield* first.saveStreamCursor({ lastEventId, lastFrameAt: 0 });
        const restarted = yield* makeOnDisk(directory);
        assert.deepStrictEqual(yield* restarted.streamCursor, { lastEventId, lastFrameAt: 0 });
      }),
  );

  it.effect.each([
    ["seen", ""],
    ["seen", '{"C01":"-1.000000"}'],
    ["dismissed", "{"],
    ["dismissed", '{"C01@9.999999":-1}'],
    ["cursor", "null"],
    ["cursor", '{"lastEventId":"event-2"}'],
  ] as const)("recovers the %s document from %j without losing healthy documents", ([key, raw]) => {
    const warnings: string[] = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* tempDirectory;
      const first = yield* makeOnDisk(directory);
      yield* first.markSeen("C01", older);
      yield* first.dismiss(firstMessage);
      yield* first.saveStreamCursor(cursor);
      yield* fs.writeFileString(path.join(directory, key), raw);

      const restarted = yield* makeOnDisk(directory);
      assert.strictEqual(yield* restarted.seenTs("C01"), key === "seen" ? undefined : older);
      assert.strictEqual(yield* restarted.isDismissed(firstMessage), key !== "dismissed");
      assert.deepStrictEqual(yield* restarted.streamCursor, key === "cursor" ? undefined : cursor);
      assert.lengthOf(warnings, 1);

      if (key === "seen") yield* restarted.markSeen("C01", newer);
      if (key === "dismissed") yield* restarted.dismiss(firstMessage);
      if (key === "cursor") yield* restarted.saveStreamCursor(cursor);
      const repaired = yield* makeOnDisk(directory);
      assert.strictEqual(yield* repaired.seenTs("C01"), key === "seen" ? newer : older);
      assert.isTrue(yield* repaired.isDismissed(firstMessage));
      assert.deepStrictEqual(yield* repaired.streamCursor, cursor);
      assert.lengthOf(warnings, 1);
    }).pipe(Effect.provide(withWarningCapture(warnings)));
  });

  it.effect("undoes a dismissal after restart and persists duplicate or missing undo safely", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const first = yield* makeOnDisk(directory);
      yield* first.dismiss(firstMessage);
      yield* first.dismiss(secondMessage);
      const restarted = yield* makeOnDisk(directory);
      assert.isTrue(yield* restarted.isDismissed(firstMessage));
      yield* restarted.undismiss(firstMessage);
      assert.isFalse(yield* restarted.isDismissed(firstMessage));
      yield* restarted.undismiss(firstMessage);
      yield* restarted.undismiss("C02@10.000000");

      const again = yield* makeOnDisk(directory);
      assert.isFalse(yield* again.isDismissed(firstMessage));
      assert.isTrue(yield* again.isDismissed(secondMessage));
      assert.isFalse(yield* again.isDismissed("C02@10.000000"));
    }),
  );

  it.effect("clears one seen marker across restart, and that key can be marked again", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const first = yield* makeOnDisk(directory);
      yield* first.markSeen("C01", newer);
      yield* first.markSeen("C02", newer);
      yield* first.clearSeen("C01");
      yield* first.clearSeen("C01");
      assert.isUndefined(yield* first.seenTs("C01"));
      const restarted = yield* makeOnDisk(directory);
      assert.isUndefined(yield* restarted.seenTs("C01"));
      assert.strictEqual(yield* restarted.seenTs("C02"), newer);
      yield* restarted.markSeen("C01", older);
      assert.strictEqual(yield* restarted.seenTs("C01"), older);
    }),
  );

  it.effect.each([
    ["9.999999", "10.000000"],
    ["10.000001", "10.000001"],
    ["010.000000", "10.000000"],
  ] as const)("marking %s over 10.000000 stores %s", ([candidate, expected]) =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const first = yield* makeOnDisk(directory);
      yield* first.markSeen("C01", newer);
      const restarted = yield* makeOnDisk(directory);
      yield* restarted.markSeen("C01", SlackTs.make(candidate));
      assert.strictEqual(yield* restarted.seenTs("C01"), SlackTs.make(expected));
      const again = yield* makeOnDisk(directory);
      assert.strictEqual(yield* again.seenTs("C01"), SlackTs.make(expected));
    }),
  );

  it.effect("keeps the 5,000 newest numeric timestamps when the cap is crossed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* tempDirectory;
      const file = path.join(directory, "seen");
      yield* fs.writeFileString(
        file,
        JSON.stringify(
          Object.fromEntries(
            Array.from({ length: 4_999 }, (_, i) => [`C${i + 10}`, `${i + 10}.000000`]),
          ),
        ),
      );
      const store = yield* makeOnDisk(directory);
      yield* store.markSeen("C09", older);
      assert.strictEqual(yield* store.seenTs("C09"), older);
      yield* store.markSeen("C00", SlackTs.make("0.000000"));
      assert.isUndefined(yield* store.seenTs("C00"));
      yield* store.markSeen("C5009", SlackTs.make("5009.000000"));
      assert.isUndefined(yield* store.seenTs("C09"));

      const restarted = yield* makeOnDisk(directory);
      assert.isUndefined(yield* restarted.seenTs("C00"));
      assert.isUndefined(yield* restarted.seenTs("C09"));
      assert.strictEqual(yield* restarted.seenTs("C10"), "10.000000");
      assert.strictEqual(yield* restarted.seenTs("C5009"), "5009.000000");
      assert.lengthOf(Object.keys(JSON.parse(yield* fs.readFileString(file))), 5_000);
    }),
  );

  it.effect("keeps 2,000 newest dismissals and refreshes the time on a repeat dismissal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* tempDirectory;
      const file = path.join(directory, "dismissed");
      yield* fs.writeFileString(
        file,
        JSON.stringify(
          Object.fromEntries(Array.from({ length: 1_999 }, (_, i) => [`C${i + 10}@10.000000`, i])),
        ),
      );
      yield* TestClock.setTime(1_999);
      const first = yield* makeOnDisk(directory);
      yield* first.dismiss(firstMessage);
      assert.isTrue(yield* first.isDismissed("C10@10.000000"));
      yield* TestClock.setTime(2_000);
      yield* first.dismiss("C10@10.000000");
      yield* TestClock.setTime(2_001);
      yield* first.dismiss(secondMessage);
      assert.isFalse(yield* first.isDismissed("C11@10.000000"));
      const restarted = yield* makeOnDisk(directory);
      assert.isTrue(yield* restarted.isDismissed("C10@10.000000"));
      assert.isFalse(yield* restarted.isDismissed("C11@10.000000"));
      assert.isTrue(yield* restarted.isDismissed("C12@10.000000"));
      assert.isTrue(yield* restarted.isDismissed(secondMessage));
      assert.lengthOf(Object.keys(JSON.parse(yield* fs.readFileString(file))), 2_000);
    }),
  );

  it.effect("expires dismissals at 30 days in memory and on restart", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      yield* TestClock.setTime(0);
      const first = yield* makeOnDisk(directory);
      yield* first.dismiss(firstMessage);
      yield* TestClock.setTime(1);
      yield* first.dismiss(secondMessage);
      yield* TestClock.setTime(thirtyDays - 1);
      assert.isTrue(yield* first.isDismissed(firstMessage));
      yield* TestClock.setTime(thirtyDays);
      assert.isFalse(yield* first.isDismissed(firstMessage));
      const restarted = yield* makeOnDisk(directory);
      assert.isFalse(yield* restarted.isDismissed(firstMessage));
      assert.isTrue(yield* restarted.isDismissed(secondMessage));
      yield* TestClock.setTime(thirtyDays + 2);
      assert.isFalse(yield* restarted.isDismissed(secondMessage));
    }),
  );

  it.effect.each(["occupied by a file", "unwritable"] as const)(
    "uses memory and logs one warning when the configured Slack directory is %s",
    (mode) => {
      const warnings: string[] = [];
      return Effect.gen(function* () {
        const root = yield* tempDirectory;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const directory = path.join(config.stateDir, "slack");
          if (mode === "occupied by a file") yield* fs.writeFileString(directory, "occupied");
          const store = yield* SlackLocalState.SlackLocalState.pipe(
            Effect.provide(SlackLocalState.layer),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              access: (target, options) =>
                mode === "unwritable" && target === directory && options?.writable
                  ? fs.access(path.join(root, "missing"))
                  : fs.access(target, options),
            }),
          );
          yield* store.markSeen("C01", newer);
          yield* store.dismiss(firstMessage);
          yield* store.saveStreamCursor(cursor);
          assert.strictEqual(yield* store.seenTs("C01"), newer);
          assert.isTrue(yield* store.isDismissed(firstMessage));
          assert.deepStrictEqual(yield* store.streamCursor, cursor);
          assert.lengthOf(warnings, 1);
          assert.match(warnings.join("\n"), /Slack.*memory/);
          if (mode === "unwritable") assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
        }).pipe(Effect.provide(ServerConfig.layerTest(root, root)));
      }).pipe(Effect.provide(withWarningCapture(warnings)));
    },
  );
});

it.effect("loads lazily once and serializes concurrent writes across all documents", () =>
  Effect.gen(function* () {
    const backing = yield* KeyValueStore.KeyValueStore;
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    const writes: string[] = [];
    const store = yield* SlackLocalState.make.pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, {
        ...backing,
        get: (key) =>
          Effect.suspend(() => {
            reads.push(key);
            return backing.get(key);
          }),
        set: (key, value) =>
          Effect.suspend(() => {
            writes.push(key);
            const write = backing.set(key, value);
            return writes.length === 1
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(write),
                )
              : write;
          }),
      }),
    );
    assert.deepStrictEqual(reads, []);
    const first = yield* store.markSeen("C01", newer).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const otherSeen = yield* store
      .markSeen("C02", older)
      .pipe(Effect.forkChild({ startImmediately: true }));
    const olderSeen = yield* store
      .markSeen("C01", older)
      .pipe(Effect.forkChild({ startImmediately: true }));
    const dismissal = yield* store
      .dismiss(firstMessage)
      .pipe(Effect.forkChild({ startImmediately: true }));
    const cursorSave = yield* store
      .saveStreamCursor(cursor)
      .pipe(Effect.forkChild({ startImmediately: true }));
    const pendingWrites = [...writes];
    yield* Deferred.succeed(release, undefined);
    yield* Effect.all([
      Fiber.join(first),
      Fiber.join(otherSeen),
      Fiber.join(olderSeen),
      Fiber.join(dismissal),
      Fiber.join(cursorSave),
    ]);
    assert.deepStrictEqual(pendingWrites, ["seen"]);
    assert.strictEqual(yield* store.seenTs("C01"), newer);
    assert.isTrue(yield* store.isDismissed(firstMessage));
    assert.deepStrictEqual(yield* store.streamCursor, cursor);
    for (const key of ["seen", "dismissed", "cursor"]) {
      assert.lengthOf(
        reads.filter((read) => read === key),
        1,
      );
    }

    const restarted = yield* SlackLocalState.make;
    assert.strictEqual(yield* restarted.seenTs("C01"), newer);
    assert.strictEqual(yield* restarted.seenTs("C02"), older);
    assert.isTrue(yield* restarted.isDismissed(firstMessage));
    assert.deepStrictEqual(yield* restarted.streamCursor, cursor);
  }).pipe(Effect.provide(KeyValueStore.layerMemory)),
);

it.effect("warns on failed reads and serves in-memory state without writing", () => {
  const warnings: string[] = [];
  const fail = Effect.fail(unavailable);
  const backing = KeyValueStore.make({
    get: () => fail,
    getUint8Array: () => fail,
    set: () => fail,
    remove: () => fail,
    clear: fail,
    size: fail,
    keys: fail,
  });
  return Effect.gen(function* () {
    const store = yield* SlackLocalState.make;
    assert.isUndefined(yield* store.seenTs("C01"));
    assert.isFalse(yield* store.isDismissed(firstMessage));
    assert.isUndefined(yield* store.streamCursor);
    assert.lengthOf(warnings, 3);
    yield* store.markSeen("C01", newer);
    yield* store.dismiss(firstMessage);
    yield* store.saveStreamCursor(cursor);
    assert.strictEqual(yield* store.seenTs("C01"), newer);
    assert.isTrue(yield* store.isDismissed(firstMessage));
    assert.deepStrictEqual(yield* store.streamCursor, cursor);
    assert.lengthOf(warnings, 6);
    yield* store.clearSeen("C01");
    yield* store.undismiss(firstMessage);
    assert.isUndefined(yield* store.seenTs("C01"));
    assert.isFalse(yield* store.isDismissed(firstMessage));
    assert.lengthOf(warnings, 8);
  }).pipe(
    Effect.provideService(KeyValueStore.KeyValueStore, backing),
    Effect.provide(withWarningCapture(warnings)),
  );
});

it.effect("preserves state through a failed write and persists it on the next change", () => {
  const warnings: string[] = [];
  return Effect.gen(function* () {
    const backing = yield* KeyValueStore.KeyValueStore;
    const first = yield* SlackLocalState.make;
    yield* first.markSeen("C01", newer);
    let fail = true;
    const store = yield* SlackLocalState.make.pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, {
        ...backing,
        set: (key, value) =>
          Effect.suspend(() => (fail ? Effect.fail(unavailable) : backing.set(key, value))),
      }),
    );
    yield* store.markSeen("C02", older);
    assert.strictEqual(yield* store.seenTs("C01"), newer);
    assert.strictEqual(yield* store.seenTs("C02"), older);
    assert.lengthOf(warnings, 1);
    fail = false;
    yield* store.markSeen("C03", newer);

    const restarted = yield* SlackLocalState.make;
    assert.strictEqual(yield* restarted.seenTs("C01"), newer);
    assert.strictEqual(yield* restarted.seenTs("C02"), older);
    assert.strictEqual(yield* restarted.seenTs("C03"), newer);
    assert.lengthOf(warnings, 1);
  }).pipe(Effect.provide(Layer.mergeAll(KeyValueStore.layerMemory, withWarningCapture(warnings))));
});

it.effect(
  "never replaces a document it could not read and replays unsaved changes once it can",
  () => {
    const warnings: string[] = [];
    return Effect.gen(function* () {
      const backing = yield* KeyValueStore.KeyValueStore;
      const first = yield* SlackLocalState.make;
      yield* first.markSeen("C01", newer);
      let unreadable = true;
      const writes: string[] = [];
      const store = yield* SlackLocalState.make.pipe(
        Effect.provideService(KeyValueStore.KeyValueStore, {
          ...backing,
          get: (key) => (unreadable ? Effect.fail(unavailable) : backing.get(key)),
          set: (key, value) =>
            Effect.suspend(() => {
              writes.push(key);
              return backing.set(key, value);
            }),
        }),
      );
      assert.isUndefined(yield* store.seenTs("C01"));
      yield* store.markSeen("C02", older);
      assert.strictEqual(yield* store.seenTs("C02"), older);
      assert.deepStrictEqual(writes, []);
      assert.lengthOf(warnings, 2);

      unreadable = false;
      yield* store.markSeen("C03", newer);
      assert.strictEqual(yield* store.seenTs("C01"), newer);
      assert.strictEqual(yield* store.seenTs("C02"), older);

      const restarted = yield* SlackLocalState.make;
      assert.strictEqual(yield* restarted.seenTs("C01"), newer);
      assert.strictEqual(yield* restarted.seenTs("C02"), older);
      assert.strictEqual(yield* restarted.seenTs("C03"), newer);
    }).pipe(
      Effect.provide(Layer.mergeAll(KeyValueStore.layerMemory, withWarningCapture(warnings))),
    );
  },
);

it.effect("replays removals and ordering made while a document was unreadable", () =>
  Effect.gen(function* () {
    const backing = yield* KeyValueStore.KeyValueStore;
    const first = yield* SlackLocalState.make;
    yield* first.markSeen("C01", newer);
    yield* first.markSeen("C02", newer);
    yield* first.markSeen("C03", newer);
    yield* first.dismiss(firstMessage);
    let unreadable = true;
    const store = yield* SlackLocalState.make.pipe(
      Effect.provideService(KeyValueStore.KeyValueStore, {
        ...backing,
        get: (key) => (unreadable ? Effect.fail(unavailable) : backing.get(key)),
      }),
    );

    yield* store.clearSeen("C01");
    yield* store.markSeen("C02", older);
    yield* store.clearSeen("C03");
    yield* store.markSeen("C03", older);
    yield* store.undismiss(firstMessage);
    unreadable = false;
    yield* store.markSeen("C09", older);
    yield* store.dismiss(secondMessage);

    const restarted = yield* SlackLocalState.make;
    assert.isUndefined(yield* restarted.seenTs("C01"));
    assert.strictEqual(yield* restarted.seenTs("C02"), newer);
    assert.strictEqual(yield* restarted.seenTs("C03"), older);
    assert.strictEqual(yield* restarted.seenTs("C09"), older);
    assert.isFalse(yield* restarted.isDismissed(firstMessage));
    assert.isTrue(yield* restarted.isDismissed(secondMessage));
  }).pipe(Effect.provide(KeyValueStore.layerMemory)),
);
