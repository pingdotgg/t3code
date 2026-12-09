import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NodeModule from "node:module";

import type * as Koffi from "koffi";

/** Shell32 `SHFileOperationW` operation and flag constants (`<shellapi.h>`). */
export const FO_DELETE = 0x0003;
export const FOF_SILENT = 0x0004;
export const FOF_NOCONFIRMATION = 0x0010;
export const FOF_ALLOWUNDO = 0x0040;
export const FOF_NOERRORUI = 0x0400;
export const RECYCLE_BIN_FLAGS = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI;

export const NativeTrasherErrorCode = Schema.Literals([
  "unsupported_platform",
  "trash_failed",
  "aborted",
]);
export type NativeTrasherErrorCode = typeof NativeTrasherErrorCode.Type;

export class NativeTrasherError extends Schema.TaggedError<NativeTrasherError>()(
  "NativeTrasherError",
  {
    code: NativeTrasherErrorCode,
    reason: Schema.String,
    statusCode: Schema.optionalKey(Schema.Number),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class NativeTrasher extends Context.Service<
  NativeTrasher,
  {
    /** Moves validated absolute paths to the OS Recycle Bin. */
    readonly trash: (paths: ReadonlyArray<string>) => Effect.Effect<void, NativeTrasherError>;
  }
>()("t3/vanator/files/NativeTrasher") {}

/**
 * Encodes file paths as a double-NUL-terminated UTF-16LE buffer for `SHFILEOPSTRUCTW.pFrom`.
 * Each path is separated by a single NUL code unit, followed by an extra terminating NUL.
 */
export function encodeDoubleNullUtf16(paths: ReadonlyArray<string>): Buffer {
  if (paths.length === 0) {
    throw new Error("At least one path is required for SHFileOperationW.");
  }
  for (const entry of paths) {
    if (entry.length === 0 || entry.includes("\0")) {
      throw new Error(
        "Paths passed to SHFileOperationW must be non-empty and contain no NUL bytes.",
      );
    }
  }
  return Buffer.from(`${paths.join("\0")}\0\0`, "utf16le");
}

interface ShFileOpStruct {
  hwnd: unknown;
  wFunc: number;
  pFrom: Buffer;
  pTo: unknown;
  fFlags: number;
  fAnyOperationsAborted: number;
  hNameMappings: unknown;
  lpszProgressTitle: unknown;
}

type ShFileOperationFn = (op: ShFileOpStruct) => number;

/**
 * Binds `shell32.dll!SHFileOperationW` through koffi.
 * `<shellapi.h>` uses 1-byte packing on 32-bit x86 (`!_WIN64`) and natural alignment on 64-bit.
 */
export function bindShFileOperationW(
  koffi: typeof Koffi,
  arch: NodeJS.Architecture,
): ShFileOperationFn {
  const fields = {
    hwnd: "void *",
    wFunc: "uint32_t",
    pFrom: "uint16_t *",
    pTo: "void *",
    fFlags: "uint16_t",
    fAnyOperationsAborted: "int32_t",
    hNameMappings: "void *",
    lpszProgressTitle: "void *",
  };
  const ShFileOpStructType = arch === "ia32" ? koffi.pack(fields) : koffi.struct(fields);
  const shell32 = koffi.load("shell32.dll");
  const shFileOperationW = shell32.func("SHFileOperationW", "int", [
    koffi.inout(koffi.pointer(ShFileOpStructType)),
  ]);
  return (op) => shFileOperationW(op) as number;
}

const require = NodeModule.createRequire(import.meta.url);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  let cachedOp: ShFileOperationFn | undefined;

  const loadOp = (): ShFileOperationFn => {
    if (cachedOp === undefined) {
      const koffi = require("koffi") as typeof Koffi;
      cachedOp = bindShFileOperationW(koffi, arch);
    }
    return cachedOp;
  };

  const trash: NativeTrasher["Service"]["trash"] = Effect.fn("NativeTrasher.trash")(
    function* (paths) {
      if (platform !== "win32") {
        return yield* new NativeTrasherError({
          code: "unsupported_platform",
          reason: "Moving files to the Recycle Bin via files_trash is only supported on Windows.",
        });
      }
      if (paths.length === 0) {
        return yield* new NativeTrasherError({
          code: "trash_failed",
          reason: "At least one path is required.",
        });
      }
      const pFrom = yield* Effect.try({
        try: () => encodeDoubleNullUtf16(paths),
        catch: (cause) =>
          new NativeTrasherError({
            code: "trash_failed",
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      });

      const op: ShFileOpStruct = {
        hwnd: null,
        wFunc: FO_DELETE,
        pFrom,
        pTo: null,
        fFlags: RECYCLE_BIN_FLAGS,
        fAnyOperationsAborted: 0,
        hNameMappings: null,
        lpszProgressTitle: null,
      };

      const statusCode = yield* Effect.try({
        try: () => loadOp()(op),
        catch: (cause) =>
          new NativeTrasherError({
            code: "trash_failed",
            reason:
              cause instanceof Error
                ? `SHFileOperationW failed: ${cause.message}`
                : "SHFileOperationW failed.",
            cause,
          }),
      });

      if (statusCode !== 0) {
        return yield* new NativeTrasherError({
          code: "trash_failed",
          reason: `SHFileOperationW failed with error code 0x${statusCode.toString(16)} (${statusCode}).`,
          statusCode,
        });
      }

      if (op.fAnyOperationsAborted !== 0) {
        return yield* new NativeTrasherError({
          code: "aborted",
          reason: "SHFileOperationW reported that one or more Recycle Bin operations were aborted.",
        });
      }
    },
  );

  return NativeTrasher.of({ trash });
});

export const layer = Layer.effect(NativeTrasher, make);
