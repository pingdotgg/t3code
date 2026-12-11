import * as HostProcess from "@t3tools/shared/HostProcess";

// Node's rename replaces an existing destination. A separate stat cannot guard
// against a different process creating it before the rename reaches the kernel.
async function bindRename() {
  const { default: koffi } = await import("koffi");
  const platform = HostProcess.Platform.defaultValue();
  if (platform === "darwin") {
    const rename = koffi.load(null).func("renamex_np", "int", ["str", "str", "uint"]);
    const RENAME_EXCL = 4;
    return (from: string, to: string, done: Completion) =>
      rename.async(from, to, RENAME_EXCL, done);
  }
  if (platform === "linux") {
    const rename = koffi.load(null).func("renameat2", "int", ["int", "str", "int", "str", "uint"]);
    const AT_FDCWD = -100;
    const RENAME_NOREPLACE = 1;
    return (from: string, to: string, done: Completion) =>
      rename.async(AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE, done);
  }
  if (platform === "win32") {
    const move = koffi
      .load("kernel32.dll")
      .func("__stdcall", "MoveFileW", "int", ["str16", "str16"]);
    return (from: string, to: string, done: Completion) =>
      move.async(from, to, (error: unknown, ok: number) => done(error, ok ? 0 : -1));
  }
  throw new Error("Exclusive rename is unavailable on this platform.");
}

type Completion = (error: unknown, status: number) => void;
let binding: ReturnType<typeof bindRename> | undefined;

export async function renameExclusive(from: string, to: string): Promise<void> {
  const rename = await (binding ??= bindRename());
  await new Promise<void>((resolve, reject) => {
    rename(from, to, (error, status) => {
      if (error || status !== 0)
        reject(error ?? new Error("Could not move entry without replacing the destination."));
      else resolve();
    });
  });
}
