import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { GuestWorkspace } from "../workspace/ManagedGuestWorkspace.ts";
import { readGuestGitStatus } from "./GuestGitStatus.ts";

it.effect("reads branch and file changes from Git in the owning guest", () =>
  Effect.gen(function* () {
    const output = {
      status:
        "# branch.oid 123abc\0# branch.head work\0# branch.upstream origin/work\0# branch.ab +2 -1\0? scratch.txt\0",
      diff: "2\t3\ttracked file.txt\0",
      remote: "origin\n",
    };
    const checkout: GuestWorkspace = {
      workspaceRoot: "/host/pool/slots/slot-01",
      fileOp: () => Effect.die("Unexpected file operation"),
      git: ({ args }) =>
        Effect.succeed({
          code: ChildProcessSpawner.ExitCode(0),
          stdout: output[args[0] as keyof typeof output],
          stderr: "",
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    };

    const status = yield* readGuestGitStatus(checkout);
    assert.strictEqual(status.refName, "work");
    assert.isTrue(status.hasPrimaryRemote);
    assert.isTrue(status.hasUpstream);
    assert.strictEqual(status.aheadCount, 2);
    assert.strictEqual(status.behindCount, 1);
    assert.deepStrictEqual(status.workingTree, {
      rootPath: checkout.workspaceRoot,
      files: [
        { path: "scratch.txt", insertions: 0, deletions: 0 },
        { path: "tracked file.txt", insertions: 2, deletions: 3 },
      ],
      insertions: 2,
      deletions: 3,
    });
    output.remote = "";
    assert.isFalse((yield* readGuestGitStatus(checkout)).hasPrimaryRemote);
    assert.isTrue(
      (yield* readGuestGitStatus({ ...checkout, gitRelay: { push: true } })).hasPrimaryRemote,
    );
  }),
);
