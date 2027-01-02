import * as NodeModule from "node:module";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

/** Makes reading the lock folder fail as Windows does while another process deletes it. */
const refuseLockReads = (refusals: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const nodeFs = process.getBuiltinModule("node:fs");
      const readdirSync = nodeFs.readdirSync;
      let count = 0;
      const reads = vi.spyOn(nodeFs, "readdirSync").mockImplementation(((
        ...args: Parameters<typeof readdirSync>
      ) => {
        if (!String(args[0]).endsWith(".selection-lock") || count >= refusals) {
          return readdirSync(...args);
        }
        count += 1;
        throw Object.assign(new Error(`EPERM: read ${count} refused`), { code: "EPERM" });
      }) as typeof readdirSync);
      const nodeOs = process.getBuiltinModule("node:os");
      const os = vi.spyOn(nodeOs, "platform").mockReturnValue("win32");
      NodeModule.syncBuiltinESMExports();
      return () => {
        reads.mockRestore();
        os.mockRestore();
        NodeModule.syncBuiltinESMExports();
      };
    }),
    (restore) => Effect.sync(restore),
  );

it.layer(NodeServices.layer)("service selection lock", (it) => {
  it.effect("reclaims a lease from an earlier boot even when its PID is live again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-selection-lock-" });
      const selectionPath = path.join(root, "service-state.json");
      const lock = `${selectionPath}.selection-lock`;
      const stale = `${process.pid}.1.00000000-0000-4000-8000-000000000000`;
      yield* fs.makeDirectory(lock, { recursive: true });
      yield* fs.writeFileString(path.join(lock, stale), "");

      const release = yield* Effect.promise(() => acquireServiceSelectionLock(selectionPath));
      const owners = yield* fs.readDirectory(lock);
      assert.equal(owners.length, 1);
      assert.notEqual(owners[0], stale);
      assert.isTrue(owners[0]!.startsWith(`${process.pid}.`));
      release();
      assert.isFalse(yield* fs.exists(lock));
    }),
  );

  it.effect("waits on a contended live lease until the first holder releases it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-selection-lock-" });
      const selectionPath = path.join(root, "service-state.json");
      const lock = `${selectionPath}.selection-lock`;

      const releaseFirst = yield* Effect.promise(() => acquireServiceSelectionLock(selectionPath));
      let signalRetryStarted!: () => void;
      const retryStarted = new Promise<void>((resolve) => {
        signalRetryStarted = resolve;
      });
      let releaseRetryGate!: () => void;
      const retryGate = new Promise<void>((resolve) => {
        releaseRetryGate = resolve;
      });
      let secondAcquired = false;
      const second = acquireServiceSelectionLock(selectionPath, {
        waitForRetry: () => {
          signalRetryStarted();
          return retryGate;
        },
      }).then((release) => {
        secondAcquired = true;
        return release;
      });
      yield* Effect.promise(() => retryStarted);
      assert.isFalse(secondAcquired);
      releaseFirst();
      releaseRetryGate();
      const releaseSecond = yield* Effect.promise(() => second);
      assert.isTrue(secondAcquired);
      releaseSecond();
      assert.isFalse(yield* fs.exists(lock));
    }),
  );

  it.effect("waits on Windows while the previous holder's lock folder is being deleted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-selection-lock-" });
      const selectionPath = path.join(root, "service-state.json");

      const releaseFirst = yield* Effect.promise(() => acquireServiceSelectionLock(selectionPath));
      yield* refuseLockReads(1);
      let retries = 0;
      const releaseSecond = yield* Effect.promise(() =>
        acquireServiceSelectionLock(selectionPath, {
          waitForRetry: async () => {
            retries += 1;
            if (retries === 1) releaseFirst();
          },
        }),
      );
      assert.equal(retries, 1);
      releaseSecond();
      assert.isFalse(yield* fs.exists(`${selectionPath}.selection-lock`));
    }),
  );

  it.effect("reports the first refusal when Windows never lets the lock folder be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-selection-lock-" });
      const selectionPath = path.join(root, "service-state.json");

      const releaseFirst = yield* Effect.promise(() => acquireServiceSelectionLock(selectionPath));
      yield* refuseLockReads(Number.POSITIVE_INFINITY);
      let now = 0;
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(Date, "now").mockImplementation(() => now)),
        (clock) => Effect.sync(() => clock.mockRestore()),
      );
      const failure = yield* Effect.promise(() =>
        acquireServiceSelectionLock(selectionPath, {
          waitForRetry: async () => {
            now += 10_000;
          },
        }).then(
          () => null,
          (error: Error) => error,
        ),
      );
      assert.equal(now, 30_000);
      assert.equal(failure?.message, "EPERM: read 1 refused");
      releaseFirst();
    }),
  );

  it.effect("reports the first refusal when Windows never lets a dead owner's file go", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-selection-lock-" });
      const selectionPath = path.join(root, "service-state.json");
      const lock = `${selectionPath}.selection-lock`;
      // An owner from an earlier boot is dead whatever its PID says now.
      const deadOwner = `${process.pid}.1.dead`;
      yield* fs.makeDirectory(lock);
      yield* fs.writeFileString(path.join(lock, deadOwner), "");

      yield* refuseLockReads(0);
      let now = 1_700_000_000_000;
      const start = now;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const nodeFs = process.getBuiltinModule("node:fs");
          const unlinkSync = nodeFs.unlinkSync;
          let count = 0;
          const unlinks = vi.spyOn(nodeFs, "unlinkSync").mockImplementation((file) => {
            if (!String(file).endsWith(deadOwner)) return unlinkSync(file);
            count += 1;
            const code = count === 1 ? "EBUSY" : "EACCES";
            throw Object.assign(new Error(`${code}: unlink ${count} refused`), { code });
          });
          const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
          NodeModule.syncBuiltinESMExports();
          return () => {
            clock.mockRestore();
            unlinks.mockRestore();
            NodeModule.syncBuiltinESMExports();
          };
        }),
        (restore) => Effect.sync(restore),
      );
      const failure = yield* Effect.promise(() =>
        acquireServiceSelectionLock(selectionPath, {
          waitForRetry: async () => {
            now += 10_000;
          },
        }).then(
          () => null,
          (error: Error) => error,
        ),
      );
      assert.equal(now - start, 30_000);
      assert.equal(failure?.message, "EBUSY: unlink 1 refused");
    }),
  );
});
