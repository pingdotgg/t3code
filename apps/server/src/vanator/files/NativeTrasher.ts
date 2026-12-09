import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NodeModule from "node:module";

import type * as Koffi from "koffi";

/** Shell32 `SHFileOperationW` operation and flag constants (`<shellapi.h>`). */
const FO_DELETE = 0x0003;
const FOF_SILENT = 0x0004;
const FOF_NOCONFIRMATION = 0x0010;
const FOF_ALLOWUNDO = 0x0040;
const FOF_NOERRORUI = 0x0400;
// FOF_WANTNUKEWARNING (0x4000) is omitted: it overrides FOF_NOCONFIRMATION by showing a modal
// dialog rather than failing silently, which would block this server process.
const RECYCLE_BIN_FLAGS = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI;

/** Kernel32 `GetDriveTypeW` fixed local disk return value (`<fileapi.h>`). */
const DRIVE_FIXED = 3;
const WIN32_DRIVE_ROOT_RE = /^(?:\\\\\?\\)?([a-zA-Z]):[/\\]/;

export const NativeTrasherErrorCode = Schema.Literals([
  "unsupported_platform",
  "recycle_bin_unavailable",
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

export interface NativeTrashOptions {
  readonly driveCheckPaths?: ReadonlyArray<string>;
}

export class NativeTrasher extends Context.Service<
  NativeTrasher,
  {
    /** Moves validated absolute paths to the OS Recycle Bin. */
    readonly trash: (
      paths: ReadonlyArray<string>,
      options?: NativeTrashOptions,
    ) => Effect.Effect<void, NativeTrasherError>;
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
type GetDriveTypeFn = (rootPath: string) => number;
/** Returns the mount root of the volume holding `target`, or null when Windows cannot resolve it. */
type GetVolumePathNameFn = (target: string) => string | null;

export interface NativeTrasherBindings {
  readonly shFileOperationW?: ShFileOperationFn;
  readonly getDriveTypeW?: GetDriveTypeFn;
  readonly getVolumePathNameW?: GetVolumePathNameFn;
}

function extractDriveRoot(target: string): string | null {
  const match = WIN32_DRIVE_ROOT_RE.exec(target);
  return match?.[1] === undefined ? null : `${match[1].toUpperCase()}:\\`;
}

/**
 * Binds `shell32.dll!SHFileOperationW` through koffi.
 * `<shellapi.h>` uses 1-byte packing on 32-bit x86 (`!_WIN64`) and natural alignment on 64-bit.
 */
function bindShFileOperationW(koffi: typeof Koffi, arch: NodeJS.Architecture): ShFileOperationFn {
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

function bindGetDriveTypeW(koffi: typeof Koffi): GetDriveTypeFn {
  const kernel32 = koffi.load("kernel32.dll");
  const getDriveTypeW = kernel32.func("GetDriveTypeW", "uint32_t", ["str16"]);
  return (rootPath) => getDriveTypeW(rootPath) as number;
}

const VOLUME_PATH_BUFFER_CHARS = 32_768;

function bindGetVolumePathNameW(koffi: typeof Koffi): GetVolumePathNameFn {
  const kernel32 = koffi.load("kernel32.dll");
  const getVolumePathNameW = kernel32.func("GetVolumePathNameW", "bool", [
    "str16",
    "uint16_t *",
    "uint32_t",
  ]);
  return (target) => {
    const buffer = Buffer.alloc(VOLUME_PATH_BUFFER_CHARS * 2);
    if (!getVolumePathNameW(target, buffer, VOLUME_PATH_BUFFER_CHARS)) return null;
    const text = buffer.toString("utf16le");
    const end = text.indexOf("\0");
    const root = end === -1 ? text : text.slice(0, end);
    return root.length === 0 ? null : root;
  };
}

const require = NodeModule.createRequire(import.meta.url);

const make = Effect.fn("NativeTrasher.make")(function* (bindings?: NativeTrasherBindings) {
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  let cachedKoffi: typeof Koffi | undefined;
  let cachedOp: ShFileOperationFn | undefined = bindings?.shFileOperationW;
  let cachedGetDriveType: GetDriveTypeFn | undefined = bindings?.getDriveTypeW;
  let cachedGetVolumePathName: GetVolumePathNameFn | undefined = bindings?.getVolumePathNameW;

  const loadKoffi = (): typeof Koffi => {
    if (cachedKoffi === undefined) {
      cachedKoffi = require("koffi") as typeof Koffi;
    }
    return cachedKoffi;
  };

  const loadOp = (): ShFileOperationFn => {
    if (cachedOp === undefined) {
      cachedOp = bindShFileOperationW(loadKoffi(), arch);
    }
    return cachedOp;
  };

  const loadGetDriveType = (): GetDriveTypeFn => {
    if (cachedGetDriveType === undefined) {
      cachedGetDriveType = bindGetDriveTypeW(loadKoffi());
    }
    return cachedGetDriveType;
  };

  const loadGetVolumePathName = (): GetVolumePathNameFn => {
    if (cachedGetVolumePathName === undefined) {
      cachedGetVolumePathName = bindGetVolumePathNameW(loadKoffi());
    }
    return cachedGetVolumePathName;
  };

  const trash: NativeTrasher["Service"]["trash"] = Effect.fn("NativeTrasher.trash")(
    function* (paths, options) {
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

      const pathsToVerify =
        options?.driveCheckPaths === undefined ? paths : [...paths, ...options.driveCheckPaths];
      const checkedDrives = new Set<string>();
      for (const entry of pathsToVerify) {
        if (extractDriveRoot(entry) === null) {
          return yield* new NativeTrasherError({
            code: "recycle_bin_unavailable",
            reason: `Recycle Bin is not available for path "${entry}" (drive is not a fixed local disk); nothing was deleted.`,
          });
        }
        // A volume mounted in a folder of a fixed drive (C:\MountedUsb) has its own drive type.
        const volumeRoot = yield* Effect.try({
          try: () => loadGetVolumePathName()(entry),
          catch: (cause) =>
            new NativeTrasherError({
              code: "recycle_bin_unavailable",
              reason: `Could not resolve the volume of "${entry}"; nothing was deleted.`,
              cause,
            }),
        });
        if (volumeRoot === null) {
          return yield* new NativeTrasherError({
            code: "recycle_bin_unavailable",
            reason: `Could not resolve the volume of "${entry}"; nothing was deleted.`,
          });
        }
        const driveRoot = volumeRoot.endsWith("\\") ? volumeRoot : `${volumeRoot}\\`;
        if (checkedDrives.has(driveRoot.toLowerCase())) continue;
        const driveType = yield* Effect.try({
          try: () => loadGetDriveType()(driveRoot),
          catch: (cause) =>
            new NativeTrasherError({
              code: "recycle_bin_unavailable",
              reason:
                cause instanceof Error
                  ? `Could not verify Recycle Bin availability on drive "${driveRoot}": ${cause.message}; nothing was deleted.`
                  : `Could not verify Recycle Bin availability on drive "${driveRoot}"; nothing was deleted.`,
              cause,
            }),
        });
        if (driveType !== DRIVE_FIXED) {
          return yield* new NativeTrasherError({
            code: "recycle_bin_unavailable",
            reason: `Recycle Bin is not available on drive "${driveRoot}" (drive type ${driveType} is not a fixed local disk); nothing was deleted.`,
          });
        }
        checkedDrives.add(driveRoot.toLowerCase());
      }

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

export const layerWith = (bindings: NativeTrasherBindings) =>
  Layer.effect(NativeTrasher, make(bindings));

export const layer = Layer.effect(NativeTrasher, make());
