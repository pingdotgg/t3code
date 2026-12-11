import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { readForProcess } from "./memoryPressure.ts";

it.effect.each([
  { host: "full avg10=0.00", group: "full avg10=97.00", pressured: true },
  { host: "some avg10=30.00", group: "", pressured: true },
  { host: "full avg10=15.00", group: "", pressured: true },
  { host: "full avg10=0.00", group: "some avg10=0.00 full avg60=97.00", pressured: false },
  { host: "", group: "full avg10=0.00 avg60=97.00 total=9000000", pressured: false },
  { host: "unreadable", group: "malformed", pressured: false },
])("reads host and provider cgroup pressure: %j", ({ host, group, pressured }) =>
  readForProcess(123).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readFileString: (path) =>
          Effect.succeed(
            {
              "/proc/123/cgroup": "0::/user.slice/app-t3code.slice/provider.scope\n",
              "/proc/pressure/memory": host,
              "/sys/fs/cgroup/user.slice/app-t3code.slice/provider.scope/memory.pressure": group,
            }[path] ?? "",
          ),
      }),
    ),
    Effect.tap((result) => Effect.sync(() => assert.equal(result, pressured))),
  ),
);

it.effect("treats missing Linux pressure files as unknown and leaves other platforms alone", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* readForProcess(123));
    assert.isFalse(
      yield* readForProcess(123).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
    );
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({})),
  ),
);
