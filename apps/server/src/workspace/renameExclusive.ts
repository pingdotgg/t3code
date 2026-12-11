import * as HostProcess from "@t3tools/shared/HostProcess";

type Completion = (error: unknown, status: number) => void;
type Rename = (from: string, to: string, done: Completion) => void;

// Node's rename replaces an existing destination. A separate stat cannot guard
// against a different process creating it before the rename reaches the kernel.
async function bindRename() {
  const { default: koffi } = await import("koffi");
  const platform = HostProcess.Platform.defaultValue();
  if (platform === "win32") {
    const kernel = koffi.load("kernel32.dll");
    const move = kernel.func("__stdcall", "MoveFileW", "int", ["str16", "str16"]);
    const lastError = kernel.func("__stdcall", "GetLastError", "uint32", []);
    const ERROR_FILE_EXISTS = 80;
    const ERROR_ALREADY_EXISTS = 183;
    return {
      call: (from, to, done) => move.async(from, to, done),
      failed: (status) => status === 0,
      lastError: () => Number(lastError()),
      collision: (code) => code === ERROR_FILE_EXISTS || code === ERROR_ALREADY_EXISTS,
    } satisfies Binding;
  }
  let call: Rename;
  if (platform === "darwin") {
    const rename = koffi.load(null).func("renamex_np", "int", ["str", "str", "uint"]);
    const RENAME_EXCL = 4;
    call = (from, to, done) => rename.async(from, to, RENAME_EXCL, done);
  } else if (platform === "linux") {
    const rename = koffi.load(null).func("renameat2", "int", ["int", "str", "int", "str", "uint"]);
    const AT_FDCWD = -100;
    const RENAME_NOREPLACE = 1;
    call = (from, to, done) => rename.async(AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE, done);
  } else {
    throw new Error("Exclusive rename is unavailable on this platform.");
  }
  return {
    call,
    failed: (status) => status !== 0,
    lastError: koffi.errno,
    collision: (code) => code === koffi.os.errno.EEXIST,
  } satisfies Binding;
}

interface Binding {
  call: Rename;
  failed: (status: number) => boolean;
  lastError: () => number;
  collision: (code: number) => boolean;
}
let binding: Promise<Binding> | undefined;

export async function renameExclusive(from: string, to: string): Promise<void> {
  const rename = await (binding ??= bindRename());
  await new Promise<void>((resolve, reject) => {
    rename.call(from, to, (error, status) => {
      if (error) return reject(error);
      if (!rename.failed(status)) return resolve();
      // Koffi restores the worker's native error only for the duration of this callback.
      const errno = rename.lastError();
      reject(
        Object.assign(new Error(`Exclusive rename failed (native error ${errno}).`), {
          errno,
          ...(rename.collision(errno) ? { code: "EEXIST" } : {}),
        }),
      );
    });
  });
}
