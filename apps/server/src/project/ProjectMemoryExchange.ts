// Node's rename unlinks the destination. Only an exchange (or ReplaceFile's
// backup) captures the exact inode at the instant of publication.
import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

export async function replace(
  platform: NodeJS.Platform,
  live: string,
  staged: string,
  pending: string,
) {
  const koffi = requireForKoffi("koffi") as typeof import("koffi");
  const call = (library: string | null, signature: string, ...args: readonly unknown[]) =>
    new Promise<number>((resolve, reject) => {
      koffi
        .load(library)
        .func(signature)
        .async(...args, (error: unknown, result: number) =>
          error ? reject(error) : resolve(result),
        );
    });
  if (platform === "win32") {
    return (
      (await call(
        "kernel32.dll",
        "int __stdcall ReplaceFileW(const char16_t *, const char16_t *, const char16_t *, uint32_t, void *, void *)",
        live,
        staged,
        pending,
        0,
        null,
        null,
      )) !== 0
    );
  }
  if (platform === "darwin") {
    // RENAME_SWAP
    return (
      (await call(
        null,
        "int renamex_np(const char *, const char *, unsigned int)",
        pending,
        live,
        2,
      )) === 0
    );
  }
  // AT_FDCWD, RENAME_EXCHANGE. Fail closed on unsupported filesystems.
  return (
    platform === "linux" &&
    (await call(
      null,
      "int renameat2(int, const char *, int, const char *, unsigned int)",
      -100,
      pending,
      -100,
      live,
      2,
    )) === 0
  );
}
