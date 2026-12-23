import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { GuestWorkspace } from "../workspace/ManagedGuestWorkspace.ts";
import { listGuestGitRefs, switchGuestGitRef } from "./GuestGitActions.ts";

const cwd = "/host/pool/slots/slot-01";

function checkout(git: GuestWorkspace["git"]): GuestWorkspace {
  return {
    workspaceRoot: cwd,
    fileOp: () => Effect.die("Unexpected file operation"),
    git,
  };
}

function gitOutput(stdout: string, code = 0) {
  return {
    code: ChildProcessSpawner.ExitCode(code),
    stdout,
    stderr: "",
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  };
}

it.effect("paginates guest branches with the current and default branches first", () =>
  Effect.gen(function* () {
    const output: Readonly<Record<string, string>> = {
      "for-each-ref": [
        "refs/heads/main\t30\t\t",
        "refs/heads/origin/feature\t20\t\t",
        "refs/heads/work\t10\t\trefs/remotes/origin/work",
        "refs/remotes/origin/HEAD\t30\trefs/remotes/origin/main\t",
        "refs/remotes/origin/feature\t30\t\t",
        "refs/remotes/origin/main\t30\t\t",
        "refs/remotes/origin/work\t10\t\t",
      ].join("\n"),
      branch: "work\n",
      remote: "origin\n",
    };
    const workspace = checkout(({ args }) =>
      Effect.succeed(gitOutput(output[args[0] ?? ""] ?? "")),
    );
    const first = yield* listGuestGitRefs(workspace, { cwd, limit: 1 });
    assert.strictEqual(first.refs[0]?.name, "work");
    assert.strictEqual(first.refs[0]?.worktreePath, cwd);
    assert.strictEqual(first.nextCursor, 1);

    const next = yield* listGuestGitRefs(workspace, { cwd, cursor: 1 });
    assert.strictEqual(next.refs[0]?.name, "main");
    assert.isTrue(next.refs[0]?.isDefault);
    assert.deepStrictEqual(
      next.refs.filter(({ name }) => name === "origin/feature").map(({ isRemote }) => isRemote),
      [false],
    );
  }),
);

it.effect("gives an exact local branch precedence and keeps checkout in revision mode", () =>
  Effect.gen(function* () {
    const requests: Array<ReadonlyArray<string>> = [];
    const workspace = checkout(({ args }) =>
      Effect.sync(() => {
        requests.push(args);
        return gitOutput(args[0] === "branch" ? "origin/feature\n" : "");
      }),
    );
    const result = yield* switchGuestGitRef(workspace, { cwd, refName: "origin/feature" });
    assert.strictEqual(result.refName, "origin/feature");
    assert.deepStrictEqual(
      requests.find(([command]) => command === "checkout"),
      ["checkout", "origin/feature", "--"],
    );

    requests.length = 0;
    const error = yield* switchGuestGitRef(workspace, { cwd, refName: "--force" }).pipe(
      Effect.flip,
    );
    assert.strictEqual(error._tag, "GitCommandError");
    assert.deepStrictEqual(requests, []);
  }),
);
