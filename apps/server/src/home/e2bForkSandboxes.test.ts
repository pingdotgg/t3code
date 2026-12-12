// oxlint-disable effecttsgo/node-builtin-import -- the command runs in a real local shell.
import * as NodeChildProcess from "node:child_process";

import { expect, it } from "@effect/vitest";

import { commandOf, sizeOptions } from "./e2bForkSandboxes.ts";

it("a command runs its argv and environment as given, whatever they hold", () => {
  const output = NodeChildProcess.execFileSync(
    "sh",
    [
      "-c",
      commandOf(["sh", "-c", 'printf "%s|%s|%s|%s" "$0" "$1" "$FOO" "$HOME"', "a b", "it's;$X"], {
        FOO: "x 'y' $Z",
        HOME: "/home/user",
      }),
    ],
    { encoding: "utf8" },
  );
  expect(output).toBe("a b|it's;$X|x 'y' $Z|/home/user");
});

it("a copy asks for its size within the template's range, and a base's copy for every core and the image's own memory", () => {
  const ceiling = { cpu: 8, memoryMiB: 16384 };
  const size = (cpu: number, memoryMiB: number) => ({
    cpu,
    memoryMiB,
    cpuRequest: cpu,
    memoryRequestMiB: memoryMiB,
  });
  expect(sizeOptions(size(4, 13000), ceiling, false)).toEqual({ cpuCount: 4, memoryMB: 13056 });
  expect(sizeOptions(size(2, 4096), ceiling, false)).toEqual({ cpuCount: 2, memoryMB: 8192 });
  expect(sizeOptions(size(32, 65536), ceiling, false)).toEqual({ cpuCount: 8, memoryMB: 16384 });
  expect(sizeOptions(size(8, 16384), ceiling, true)).toEqual({ cpuCount: 8, memoryMB: 8192 });
});
