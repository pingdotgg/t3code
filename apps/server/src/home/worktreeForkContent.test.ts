// oxlint-disable effecttsgo/node-builtin-import -- Git runs against real temporary directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { archiveKey } from "./worktreeForkContent.ts";

const openFds = (target: string) =>
  NodeFS.readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return NodeFS.readlinkSync(`/proc/self/fd/${fd}`) === target;
    } catch {
      return false;
    }
  }).length;

it.skipIf(!NodeFS.existsSync("/proc/self/fd"))(
  "archiveKey leaves no descriptor open on the archive it read",
  () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3wf-archive-"));
      try {
        NodeFS.mkdirSync(NodePath.join(dir, "src"));
        NodeFS.writeFileSync(NodePath.join(dir, "src", "a.txt"), "hello");
        const archive = NodePath.join(dir, "input.tgz");
        NodeChildProcess.execFileSync("tar", ["-czf", archive, "-C", dir, "src"]);
        const real = NodeFS.realpathSync(archive);

        for (let run = 0; run < 25; run += 1) yield* archiveKey(["input"], archive);

        expect(openFds(real)).toBe(0);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    }).pipe(Effect.runPromise),
);
