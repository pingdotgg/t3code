import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import { ThreadId } from "@t3tools/contracts";
import { ChildProcessSpawner } from "effect/process";
import * as ServerConfig from "../config.ts";
import * as ManagedGuestWorkspace from "../workspace/ManagedGuestWorkspace.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("fetches and fast-forwards through the owner's guest relay", () => {
    const cwd = "/host/pool/slots/slot-01";
    const owner = ThreadId.make("relay-owner");
    const fetchCalls: ReadonlyArray<string>[] = [];
    let origin = false;
    let head = "1".repeat(40);
    const next = "2".repeat(40);
    const guest = {
      workspaceRoot: cwd,
      gitRelay: { fetch: true },
      fileOp: () => Effect.die("Unexpected file operation"),
      git: ({ args, relay }) =>
        Effect.sync(() => {
          assert.deepEqual(args.slice(0, 2), ["-C", "/workspace"]);
          const [command, ...localArgs] = args.slice(2);
          let stdout = "";
          if (relay === "fetch") {
            assert.include(args, "http.followRedirects=false");
            assert.include(args, "--no-recurse-submodules");
            fetchCalls.push(args.slice(-2));
          } else if (command === "symbolic-ref") {
            stdout = "refs/heads/work\n";
          } else if (command === "remote") {
            if (localArgs.length === 0) stdout = origin ? "origin\n" : "";
            else {
              assert.isFalse(origin);
              assert.deepEqual(localArgs, [
                "add",
                "--",
                "origin",
                "http://192.0.2.1:8181/repository.git",
              ]);
              origin = true;
            }
          } else if (command === "config") {
            stdout = localArgs.at(-1)?.endsWith(".remote") ? "origin\0" : "refs/heads/main\0";
          } else if (command === "rev-parse") {
            stdout = head + "\n";
          } else if (command === "-c") {
            assert.deepEqual(localArgs, [
              "merge.autoStash=false",
              "merge",
              "--ff-only",
              "--no-edit",
              "--",
              "refs/remotes/origin/main",
            ]);
            head = next;
          } else {
            assert.equal(command, "check-ref-format");
          }
          return {
            code: ChildProcessSpawner.ExitCode(0),
            stdout,
            stderr: "",
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
    } satisfies ManagedGuestWorkspace.GuestWorkspace;
    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      yield* workflow.pullCurrentBranch(cwd, ThreadId.make("foreign")).pipe(Effect.flip);
      assert.deepEqual(fetchCalls, []);
      yield* workflow.fetchRemote({ cwd, threadId: owner, remoteName: "origin" });
      assert.deepEqual(yield* workflow.pullCurrentBranch(cwd, owner), {
        status: "pulled",
        refName: "work",
        upstreamRef: "origin/main",
      });
      assert.deepEqual(fetchCalls, [
        ["http://192.0.2.1:8181/repository.git", "+refs/heads/*:refs/remotes/origin/*"],
        ["http://192.0.2.1:8181/repository.git", "+refs/heads/main:refs/remotes/origin/main"],
      ]);
      assert.isTrue(origin);
    }).pipe(
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.die("Managed Git fell back to the host"),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(
            Layer.succeed(ManagedGuestWorkspace.ManagedGuestWorkspace, {
              resolve: (input) =>
                input.cwd === cwd && input.threadId === owner
                  ? Effect.succeed(guest)
                  : Effect.fail(
                      new ManagedGuestWorkspace.ManagedGuestWorkspaceError({ stage: "custody" }),
                    ),
            }),
          ),
        ),
      ),
    );
  });
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
