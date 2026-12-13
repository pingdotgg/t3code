import * as NodeModule from "node:module";

// A single-executable server resolves native packages on disk through require.
const requireForFfi = NodeModule.createRequire(import.meta.url);

function bindExchange(platform: NodeJS.Platform) {
  const koffi = requireForFfi("koffi") as typeof import("koffi");
  if (platform === "win32") {
    return koffi
      .load("kernel32.dll")
      .func("int __stdcall ReplaceFileW(str16, str16, str16, uint32_t, void *, void *)");
  }
  const libc = koffi.load(null);
  return platform === "darwin"
    ? libc.func("int renamex_np(str, str, uint)")
    : libc.func("int renameat2(int, str, int, str, uint)");
}

// A plain rename can erase an edit between the last check and publication. Keep
// the entry actually replaced so the caller can check it and swap it back.
export function makeEditorFileExchange(platform: NodeJS.Platform) {
  let native: ReturnType<typeof bindExchange> | undefined;
  return async (target: string, replacement: string) => {
    const exchange = (native ??= bindExchange(platform));
    const previous = platform === "win32" ? `${replacement}.previous` : replacement;
    const result = await new Promise<number>((resolve, reject) => {
      const done = (error: unknown, value: number) => (error ? reject(error) : resolve(value));
      if (platform === "win32") {
        exchange.async(target, replacement, previous, 0, null, null, done);
      } else if (platform === "darwin") {
        exchange.async(target, replacement, 2 /* RENAME_SWAP */, done);
      } else {
        const AT_FDCWD = -100;
        exchange.async(AT_FDCWD, target, AT_FDCWD, replacement, 2 /* RENAME_EXCHANGE */, done);
      }
    });
    // ReplaceFileW can fail after moving the original to the backup (error 1177).
    if (platform === "win32" && result === 0) return { backupPath: previous };
    if (platform !== "win32" && result !== 0) {
      throw new Error("Could not exchange the workspace file.");
    }
    return previous;
  };
}
