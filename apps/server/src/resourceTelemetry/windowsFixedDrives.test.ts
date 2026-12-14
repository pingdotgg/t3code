import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { NativeBinding, readWindowsFixedDrivesNative } from "./windowsFixedDrives.ts";

describe("readWindowsFixedDrivesNative", () => {
  it.effect("returns null on non-win32 platforms without loading native bindings", () =>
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
          Layer.succeed(NativeBinding, null),
        ),
      ),
    ),
  );

  it.effect("returns null when GetLogicalDrives fails or all fixed drives fail volume lookup", () =>
    Effect.gen(function* () {
      const zeroMask = {
        DataType: { U32: 1, I32: 2, U8Array: 3, BigInt: 4 },
        load: () => 0,
      } as unknown as typeof import("ffi-rs");
      const allUnready = {
        DataType: { U32: 1, I32: 2, U8Array: 3, BigInt: 4 },
        load: ({ funcName }: { funcName: string }) => {
          if (funcName === "GetLogicalDrives") return 1 << 2;
          if (funcName === "GetDriveTypeW") return 3;
          return 0;
        },
      } as unknown as typeof import("ffi-rs");

      const first = yield* readWindowsFixedDrivesNative().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
            Layer.succeed(NativeBinding, zeroMask),
          ),
        ),
      );
      expect(first).toBeNull();

      const second = yield* readWindowsFixedDrivesNative().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
            Layer.succeed(NativeBinding, allUnready),
          ),
        ),
      );
      expect(second).toBeNull();
    }),
  );

  it.effect(
    "filters to ready fixed drives and trims UTF-16LE volume labels without stale buffer bytes",
    () =>
      Effect.gen(function* () {
        const fakeBinding = {
          DataType: { U32: 1, I32: 2, U8Array: 3, BigInt: 4 },
          load: ({
            funcName,
            paramsValue,
          }: {
            funcName: string;
            paramsValue: ReadonlyArray<unknown>;
          }) => {
            if (funcName === "GetLogicalDrives") {
              // C (fixed, long label), D (fixed, short label), E (removable), F (fixed, not ready)
              return (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5);
            }
            if (funcName === "GetDriveTypeW") {
              const root = (paramsValue[0] as Buffer).toString("utf16le").replace(/\0+$/, "");
              return root === "E:\\" ? 2 : 3;
            }
            if (funcName === "GetVolumeInformationW") {
              const root = (paramsValue[0] as Buffer).toString("utf16le").replace(/\0+$/, "");
              if (root === "F:\\") return 0;
              const buf = paramsValue[1] as Buffer;
              const label = root === "C:\\" ? "  Primary System Volume  " : "Data";
              buf.write(`${label}\0`, 0, "utf16le");
              return 1;
            }
            throw new Error(`Unexpected FFI call: ${funcName}`);
          },
        } as unknown as typeof import("ffi-rs");

        const drives = yield* readWindowsFixedDrivesNative().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Architecture, "arm64"),
              Layer.succeed(NativeBinding, fakeBinding),
            ),
          ),
        );
        expect(drives).toEqual([
          { mount: "C:\\", label: "Primary System Volume" },
          { mount: "D:\\", label: "Data" },
        ]);
      }),
  );

  it.effect("reads ready fixed drives on the live Windows host via kernel32 FFI", () =>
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
