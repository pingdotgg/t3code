import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as Schema from "effect/Schema";

export class FileExchangeUnsupported extends Schema.TaggedError<FileExchangeUnsupported>()(
  "FileExchangeUnsupported",
  { cause: Schema.Defect() },
) {}
export const isFileExchangeUnsupported = Schema.is(FileExchangeUnsupported);
export type ExchangePlatform = "darwin" | "linux";

// Single-executable servers load native packages from disk through require.
const requireForFfi = NodeModule.createRequire(import.meta.url);
const library = "t3-file-exchange";
let system: typeof import("ffi-rs") | undefined;

function bindings(platform: ExchangePlatform) {
  if (!system) {
    const ffi = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    ffi.open({ library, path: platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6" });
    system = ffi;
  }
  return system;
}

// Linux creates a fresh inode. Refuse to drop ACLs, labels or other extended attributes.
export async function hasExtendedAttributes(fd: number) {
  const { DataType, load } = bindings("linux");
  const result = await load({
    library,
    funcName: "flistxattr",
    paramsType: [DataType.I32, DataType.U8Array, DataType.U64],
    paramsValue: [fd, Buffer.alloc(1), 0],
    retType: DataType.I64,
    errno: true,
    runInNewThread: true,
  });
  return typeof result === "number" || result.value !== 0;
}

async function call(
  ...[funcName, ...args]:
    | ["fclonefileat", number, number, string, number]
    | ["renameatx_np" | "renameat2", number, string, number, string, number]
) {
  const { DataType, load } = bindings(funcName === "renameat2" ? "linux" : "darwin");
  const result = await load({
    library,
    funcName,
    paramsType: args.map((value) => (typeof value === "string" ? DataType.String : DataType.I32)),
    paramsValue: args,
    retType: DataType.I32,
    errno: true,
    runInNewThread: true,
  });
  if (typeof result === "number" || result.value !== 0) {
    if (
      typeof result !== "number" &&
      [
        NodeOS.constants.errno.ENOTSUP,
        NodeOS.constants.errno.EOPNOTSUPP,
        NodeOS.constants.errno.EXDEV,
        NodeOS.constants.errno.ENOSYS,
        NodeOS.constants.errno.EINVAL,
      ].includes(result.errnoCode)
    ) {
      throw new FileExchangeUnsupported({ cause: result });
    }
    throw new Error(`${funcName} failed`, { cause: result });
  }
}

export function cloneFile(source: number, directory: number, stage: string) {
  // CLONE_ACL | CLONE_NOFOLLOW_ANY
  return call("fclonefileat", source, directory, stage, 0x0c);
}

export function exchangeFiles(
  platform: ExchangePlatform,
  staging: number,
  directory: number,
  name: string,
) {
  // RENAME_EXCHANGE on Linux, RENAME_SWAP | RENAME_NOFOLLOW_ANY on Darwin.
  return platform === "linux"
    ? call("renameat2", staging, name, directory, name, 2)
    : call("renameatx_np", staging, name, directory, name, 0x12);
}
