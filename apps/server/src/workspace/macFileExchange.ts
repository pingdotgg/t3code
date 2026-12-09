import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as Schema from "effect/Schema";

export class FileExchangeUnsupported extends Schema.TaggedError<FileExchangeUnsupported>()(
  "FileExchangeUnsupported",
  { cause: Schema.Defect() },
) {}
export const isFileExchangeUnsupported = Schema.is(FileExchangeUnsupported);

// Single-executable servers load native packages from disk through require.
const requireForFfi = NodeModule.createRequire(import.meta.url);
const library = "t3-file-exchange";
let system: typeof import("ffi-rs") | undefined;

async function call(
  ...[funcName, ...args]:
    | ["fclonefileat", number, number, string, number]
    | ["renameatx_np", number, string, number, string, number]
) {
  if (!system) {
    const ffi = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    ffi.open({ library, path: "/usr/lib/libSystem.B.dylib" });
    system = ffi;
  }
  const { DataType, load } = system;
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

export function exchangeFiles(directory: number, stage: string, target: string) {
  // RENAME_SWAP | RENAME_NOFOLLOW_ANY. Neither name can be missing.
  return call("renameatx_np", directory, stage, directory, target, 0x12);
}
