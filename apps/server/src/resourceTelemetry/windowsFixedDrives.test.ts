import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { NativeModulePath, readWindowsFixedDrivesNative } from "./windowsFixedDrives.ts";

const writeFakeFfiModule = Effect.fn("writeFakeFfiModule")(function* (body: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "windows-fixed-drives-" });
  const modulePath = `${dir}/fake-ffi.cjs`;
  yield* fs.writeFileString(modulePath, body);
  return modulePath;
});

describe("readWindowsFixedDrivesNative", () => {
  it.effect("returns null on non-win32 platforms without starting a worker", () =>
    Effect.gen(function* () {
      const drives = yield* readWindowsFixedDrivesNative();
      expect(drives).toBeNull();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Architecture, "x64"),
        ),
      ),
    ),
  );

  it.effect("returns null on unsupported Windows architectures", () =>
    Effect.gen(function* () {
      const drives = yield* readWindowsFixedDrivesNative();
      expect(drives).toBeNull();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Architecture, "ia32"),
          Layer.succeed(NativeModulePath, null),
        ),
      ),
    ),
  );

  it.effect("returns null when GetLogicalDrives fails or all fixed drives fail volume lookup", () =>
    Effect.gen(function* () {
      const zeroMaskPath = yield* writeFakeFfiModule(`
module.exports = {
  DataType: { U32: 1, I32: 2, U8Array: 3, BigInt: 4 },
  open() {},
  load() { return 0; },
};
`);
      const allUnreadyPath = yield* writeFakeFfiModule(`
module.exports = {
  DataType: { U32: 1, I32: 2, U8Array: 3, BigInt: 4 },
  open() {},
  load({ funcName }) {
    if (funcName === "GetLogicalDrives") return 1 << 2;
    if (funcName === "GetDriveTypeW") return 3;
    return 0;
  },
};
`);

      const first = yield* readWindowsFixedDrivesNative().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
            Layer.succeed(NativeModulePath, zeroMaskPath),
          ),
        ),
      );
      expect(first).toBeNull();

      const second = yield* readWindowsFixedDrivesNative().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
            Layer.succeed(NativeModulePath, allUnreadyPath),
          ),
        ),
      );
      expect(second).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "filters to ready fixed drives and trims UTF-16LE volume labels without stale buffer bytes",
    () =>
      Effect.gen(function* () {
        const fakePath = yield* writeFakeFfiModule(`
module.exports = {
  DataType: { U32: 1, I32: 2, U8Array: 3, BigInt: 4 },
  open() {},
  load({ funcName, paramsValue }) {
    if (funcName === "GetLogicalDrives") {
      return (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5);
    }
    if (funcName === "GetDriveTypeW") {
      const root = paramsValue[0].toString("utf16le").replace(/\\0+$/, "");
      return root === "E:\\\\" ? 2 : 3;
    }
    if (funcName === "GetVolumeInformationW") {
      const root = paramsValue[0].toString("utf16le").replace(/\\0+$/, "");
      if (root === "F:\\\\") return 0;
      const label = root === "C:\\\\" ? "  Primary System Volume  " : "Data";
      paramsValue[1].write(label + "\\0", 0, "utf16le");
      return 1;
    }
    throw new Error("Unexpected FFI call: " + funcName);
  },
};
`);

        const drives = yield* readWindowsFixedDrivesNative().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Architecture, "arm64"),
              Layer.succeed(NativeModulePath, fakePath),
            ),
          ),
        );
        expect(drives).toEqual([
          { mount: "C:\\", label: "Primary System Volume" },
          { mount: "D:\\", label: "Data" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("times out a stalled volume query without blocking the event loop", () =>
    Effect.gen(function* () {
      const stalledPath = yield* writeFakeFfiModule(`
module.exports = {
  DataType: { U32: 1, I32: 2, U8Array: 3, BigInt: 4 },
  open() {},
  load({ funcName }) {
    if (funcName === "GetLogicalDrives") return 1 << 2;
    if (funcName === "GetDriveTypeW") return 3;
    const lock = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(lock, 0, 0, 30_000);
    return 0;
  },
};
`);

      const fiber = yield* Effect.forkChild(
        readWindowsFixedDrivesNative().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Architecture, "x64"),
              Layer.succeed(NativeModulePath, stalledPath),
            ),
          ),
        ),
      );
      yield* TestClock.adjust("2 seconds");
      const drives = yield* Fiber.join(fiber);
      expect(drives).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads ready fixed drives on the live Windows host via kernel32 worker", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "win32") return;
      const drives = yield* readWindowsFixedDrivesNative();
      expect(drives).not.toBeNull();
      expect(drives!.length).toBeGreaterThan(0);
      for (const drive of drives!) {
        expect(drive.mount).toMatch(/^[A-Z]:\\$/);
      }
    }),
  );
});
