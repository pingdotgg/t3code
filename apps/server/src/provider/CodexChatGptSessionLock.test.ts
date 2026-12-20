// oxlint-disable effecttsgo/node-builtin-import -- A separate Node process proves filesystem exclusion.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId, type ProviderSetupError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";
import { withChatGptSessionLock } from "./CodexChatGptSessionLock.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const lockModule = NodeModule.createRequire(import.meta.url).resolve("proper-lockfile");
const instanceId = ProviderInstanceId.make("cross-process-test");
const probe = (directory: string) =>
  Effect.promise(async () => {
    const { stdout } = await execFile(process.execPath, [
      "-e",
      `
    const { lock } = require(process.argv[1]);
    lock(process.argv[2], { realpath: false }).then(async release => {
      await release(); process.stdout.write('acquired');
    }, error => {
      if (error.code === 'ELOCKED') process.stdout.write('blocked');
      else { console.error(error); process.exitCode = 1; }
    });
  `,
      lockModule,
      NodePath.join(directory, "session.bin"),
    ]);
    return stdout;
  });

it.live("excludes another process and releases after the credential update", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const blocked = yield* withChatGptSessionLock(
        directory,
        "session",
        instanceId,
        probe(directory),
      );
      assert.strictEqual(blocked, "blocked");
      assert.strictEqual(yield* probe(directory), "acquired");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const untilCompromised = (assertHeld: Effect.Effect<void, ProviderSetupError>) =>
  assertHeld.pipe(
    Effect.flip,
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- proper-lockfile reports compromise from its own 10 s update timer, which exposes no event.
    Effect.retry({ times: 300, schedule: Schedule.spaced("100 millis") }),
  );

it.live("returns the body's result after it reacquires a compromised lease", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const result = yield* withChatGptSessionLock(
        directory,
        "session",
        instanceId,
        (assertHeld, reacquire) =>
          Effect.gen(function* () {
            yield* fs.remove(NodePath.join(directory, "session.bin.lock"), { recursive: true });
            yield* untilCompromised(assertHeld);
            yield* reacquire;
            yield* assertHeld;
            return "saved";
          }).pipe(Effect.uninterruptible),
      );
      assert.strictEqual(result, "saved");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not interrupt an in-flight refresh exchange when the lease is compromised", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      let exchangeCompleted = false;
      const result = yield* withChatGptSessionLock(
        directory,
        "session",
        instanceId,
        (assertHeld, reacquire) =>
          Effect.gen(function* () {
            yield* fs.remove(NodePath.join(directory, "session.bin.lock"), { recursive: true });
            // Stands in for the OAuth exchange: it is still in flight when the lease is lost.
            yield* untilCompromised(assertHeld).pipe(
              Effect.andThen(Effect.sync(() => (exchangeCompleted = true))),
              Effect.interruptible,
            );
            yield* reacquire;
            return "saved";
          }).pipe(Effect.uninterruptible),
      ).pipe(Effect.exit);
      assert.isTrue(exchangeCompleted);
      assert.deepStrictEqual(result, Exit.succeed("saved"));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
