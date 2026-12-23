import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  type GuestGitRequest,
  type GuestWorkspace,
  ManagedGuestWorkspace,
  ManagedGuestWorkspaceError,
} from "../workspace/ManagedGuestWorkspace.ts";
import { WorkspaceHostAccess } from "../workspace/WorkspaceHostAccess.ts";
import * as CheckpointStore from "./CheckpointStore.ts";

it.effect(
  "captures, compares and restores inside the owning guest without modifying its index",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const runner = yield* ProcessRunner.ProcessRunner;
        const environment = yield* HostProcess.Environment;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-guest-checkpoint-test-" });
        const checkout = path.join(sandbox, "checkout");
        yield* fs.makeDirectory(checkout);
        const env = {
          PATH: environment.PATH,
          HOME: sandbox,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        };
        const run = Effect.fnUntraced(function* (input: GuestGitRequest, script?: string) {
          const args =
            script === undefined ? input.args : ["-c", script, "t3-guest-test", ...input.args];
          const result = yield* runner
            .run({
              args,
              command: script === undefined ? "git" : "/bin/sh",
              cwd: checkout,
              extendEnv: false,
              env,
              stdin: input.stdin,
              outputMode: input.outputMode,
              maxOutputBytes: input.maxOutputBytes,
            })
            .pipe(
              Effect.mapError((cause) => new ManagedGuestWorkspaceError({ stage: "git", cause })),
            );
          if (result.code === null) return yield* new ManagedGuestWorkspaceError({ stage: "git" });
          return { ...result, code: result.code };
        });
        const git = Effect.fnUntraced(function* (...args: string[]) {
          const result = yield* run({ args });
          assert.strictEqual(result.code, 0, result.stderr);
          return result.stdout;
        });
        yield* git("init", "-q");
        yield* git("config", "user.name", "Guest Test");
        yield* git("config", "user.email", "guest@example.test");
        const tracked = path.join(checkout, "tracked.txt");
        yield* fs.writeFileString(tracked, "committed\n");
        yield* git("add", "tracked.txt");
        yield* git("commit", "-qm", "Fixture");

        const cwd = "/host/pool/slots/slot-01";
        const owner = ThreadId.make("owner");
        const wrongOwner = ThreadId.make("wrong-owner");
        const guest: GuestWorkspace = {
          workspaceRoot: cwd,
          fileOp: () => Effect.die("Unexpected workspace file operation"),
          git: (input) => run(input),
          gitScript: (input) => run(input, input.script),
        };
        const store = yield* CheckpointStore.make.pipe(
          Effect.provideService(WorkspaceHostAccess, (path) => Effect.succeed(path === cwd)),
          Effect.provideService(ManagedGuestWorkspace, {
            resolve: ({ threadId, cwd: requested }) =>
              threadId === owner && requested === cwd
                ? Effect.succeed(guest)
                : Effect.fail(new ManagedGuestWorkspaceError({ stage: "custody" })),
          }),
          // The guest owns this path; the host has no checkout there for Git to find.
          Effect.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
        );
        const first = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/fixture/0");
        const second = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/fixture/1");
        const target = { cwd, threadId: owner };
        assert.isTrue(yield* store.isGitRepository(cwd, owner));
        assert.isFalse(yield* store.isGitRepository(cwd));
        assert.isTrue(
          yield* store
            .hasCheckpointRef({ cwd, threadId: wrongOwner, checkpointRef: first })
            .pipe(Effect.isFailure),
        );
        assert.isTrue(
          yield* store.captureCheckpoint({ cwd, checkpointRef: first }).pipe(Effect.isFailure),
        );

        yield* fs.writeFileString(tracked, "staged\n");
        yield* git("add", "tracked.txt");
        yield* git("update-index", "--assume-unchanged", "tracked.txt");
        yield* fs.writeFileString(tracked, "first checkpoint\n");
        const index = path.join(checkout, ".git", "index");
        const originalIndex = yield* fs.readFile(index);
        assert.isNull(yield* store.captureCheckpoint({ ...target, checkpointRef: first }));
        assert.deepEqual(yield* fs.readFile(index), originalIndex);

        const untracked = path.join(checkout, "untracked.txt");
        yield* fs.writeFileString(tracked, "second checkpoint\n");
        yield* fs.writeFileString(untracked, "untracked checkpoint contents\n");
        const range = yield* store.captureCheckpoint({
          ...target,
          checkpointRef: second,
          previousCheckpointRef: first,
        });
        assert.isNotNull(range);
        assert.deepEqual(yield* fs.readFile(index), originalIndex);
        const patch = yield* store.diffCheckpoints({
          ...target,
          fromCheckpointRef: first,
          toCheckpointRef: second,
          ignoreWhitespace: false,
          filePaths: ["tracked.txt"],
        });
        assert.include(patch, "-first checkpoint");
        assert.include(patch, "+second checkpoint");
        assert.notInclude(patch, "untracked.txt");

        assert.isTrue(yield* store.restoreCheckpoint({ ...target, checkpointRef: first }));
        assert.strictEqual(yield* fs.readFileString(tracked), "first checkpoint\n");
        assert.isFalse(yield* fs.exists(untracked));
        assert.deepEqual(yield* fs.readFile(index), originalIndex);
        assert.strictEqual(yield* git("show", ":tracked.txt"), "staged\n");

        yield* store.deleteCheckpointRefs({ ...target, checkpointRefs: [first, second] });
        assert.isFalse(yield* store.hasCheckpointRef({ ...target, checkpointRef: first }));
        assert.isFalse(yield* store.hasCheckpointRef({ ...target, checkpointRef: second }));
      }),
    ).pipe(
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
