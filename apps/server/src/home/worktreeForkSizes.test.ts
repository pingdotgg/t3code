// oxlint-disable effecttsgo/node-builtin-import -- the sizes file is a real file on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";

import { commandKey, fitOf, makeCopySizes } from "./worktreeForkSizes.ts";

const floor = { cpu: 2, memoryMiB: 8192 };
const ceiling = { cpu: 8, memoryMiB: 16384 };
const asked = { cpu: 8, memoryMiB: 16384, cpuRequest: 2, memoryRequestMiB: 8192 };
const used = (peakCpu: number, peakMemoryMiB: number, samples = 4) => ({
  samples,
  cpu: 8,
  memoryMiB: 16008,
  peakCpu,
  peakMemoryMiB,
});

it("the same check in another worktree, at another commit, through heavy-slot or not, is one command", () => {
  const wrapped = (worktree: string, sha: string) =>
    `/bin/sh -c 'tar -xzf "$1" -C "$2" && shift 2 && exec "$@"' heavy-slot /mnt/agent-tmp/heavy-${sha}.tgz /home/andrew/.t3/worktrees/megpt-mono/${worktree} FOO=1 bun scripts/verify/precheck.ts --base ${sha}`;
  expect(commandKey(wrapped("t3-c34468a5", "b04d82a31f3a9109e4d3"))).toBe(
    commandKey(wrapped("t3-9f00aa11", "80bb2dccd73e1c2d4a5f")),
  );
  expect(commandKey(wrapped("t3-c34468a5", "b04d82a31f3a9109e4d3"))).toBe(
    "bun precheck.ts --base #",
  );
  expect(commandKey("bun test a.test.ts")).not.toBe(commandKey("bun test b.test.ts"));
  const chained = (last: string) =>
    `cd ~/repo && export A=1 && pnpm install --frozen-lockfile && pnpm ${last}`;
  expect(commandKey(chained("test"))).not.toBe(commandKey(chained("lint")));
});

it("a command is sized to its peak with headroom, within the platform's range, and to the most where it was cramped or killed", () => {
  expect(fitOf(used(1.2, 3000), 0, floor, ceiling)).toEqual(floor);
  expect(fitOf(used(3, 10240), 0, floor, ceiling)).toEqual({ cpu: 4, memoryMiB: 13312 });
  expect(fitOf(used(3, 15000), 0, floor, ceiling)).toEqual({ cpu: 4, memoryMiB: 16384 });
  expect(fitOf({ ...used(3.9, 3000), cpu: 4 }, 0, floor, ceiling)).toEqual({
    cpu: 8,
    memoryMiB: 8192,
  });
  expect(fitOf(used(1, 3000), 137, floor, ceiling)).toEqual(ceiling);
});

it("a command gets the most it needed in its last runs, an unseen one the least memory with the CPU it asked, and both outlive a restart", () => {
  const path = NodePath.join(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copy-sizes-")),
    "copy-sizes.e2b.json",
  );
  let clock = 0;
  const sizes = makeCopySizes(path, { floor, ceiling }, () => clock);
  expect(sizes.sizeFor("bun test", asked)).toEqual({
    cpu: 8,
    memoryMiB: 8192,
    cpuRequest: 8,
    memoryRequestMiB: 8192,
  });
  sizes.observe("bun test", used(1, 3000), 0);
  // One sample may have missed the peak, so it teaches nothing.
  sizes.observe("bun run check", used(1, 1000, 1), 0);
  clock = 60_000;
  sizes.observe("bun test", used(3, 10240), 1);
  expect(sizes.sizeFor("bun test", asked)).toEqual({
    cpu: 4,
    memoryMiB: 13312,
    cpuRequest: 4,
    memoryRequestMiB: 13312,
  });
  expect(sizes.sizeFor("bun run check", asked).memoryMiB).toBe(8192);
  sizes.observe("bun lint", used(1, 1000), 0);
  sizes.observe("bun lint", null, 124);
  expect(sizes.sizeFor("bun lint", asked)).toMatchObject(ceiling);
  // A named size sets the CPU; memory is what the command needed, or the least.
  expect(sizes.sizeFor("bun test", { ...asked, cpu: 2 }, true)).toMatchObject({
    cpu: 2,
    memoryMiB: 13312,
  });
  expect(sizes.sizeFor("bun fmt", { ...asked, cpu: 16 }, true)).toMatchObject({
    cpu: 8,
    memoryMiB: 8192,
  });

  const restarted = makeCopySizes(path, { floor, ceiling });
  expect(restarted.sizeFor("bun test", asked).memoryMiB).toBe(13312);
  expect(restarted.sizeFor("bun run check", asked).memoryMiB).toBe(8192);
});
