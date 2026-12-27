import * as NodeModule from "node:module";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

const HKEY_CURRENT_USER = -0x7fffffff;
const INTERNET_SETTINGS = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const ERROR_MORE_DATA = 234;
const RRF_RT_REG_SZ = 0x2;
const RRF_RT_REG_DWORD = 0x10;

async function readNativeExceptions(): Promise<string | undefined> {
  const koffi = requireForKoffi("koffi") as typeof import("koffi");
  const getValue = koffi
    .load("advapi32.dll")
    .func("__stdcall", "RegGetValueW", "int32", [
      "intptr_t",
      "str16",
      "str16",
      "uint32",
      "void *",
      "void *",
      "void *",
    ]);
  // On a worker thread, so the read does not hold up the server's other threads.
  const read = (name: string, type: number, capacity: number) =>
    new Promise<{ readonly status: number; readonly data: Buffer; readonly bytes: number }>(
      (resolve, reject) => {
        const data = Buffer.alloc(capacity);
        const bytes = Buffer.alloc(4);
        bytes.writeUInt32LE(capacity);
        getValue.async(
          HKEY_CURRENT_USER,
          INTERNET_SETTINGS,
          name,
          type,
          null,
          data,
          bytes,
          (error: Error | null, status: number) =>
            error ? reject(error) : resolve({ status, data, bytes: bytes.readUInt32LE() }),
        );
      },
    );
  const enabled = await read("ProxyEnable", RRF_RT_REG_DWORD, 4);
  if (enabled.status !== 0 || enabled.data.readUInt32LE() === 0) return undefined;
  let exceptions = await read("ProxyOverride", RRF_RT_REG_SZ, 4096);
  if (exceptions.status === ERROR_MORE_DATA) {
    exceptions = await read("ProxyOverride", RRF_RT_REG_SZ, exceptions.bytes);
  }
  if (exceptions.status !== 0) return "";
  return exceptions.data.subarray(0, exceptions.bytes).toString("utf16le").replace(/\0.*$/s, "");
}

/**
 * The `;`-separated exceptions of the user's Windows system proxy, read from the registry.
 * Undefined when the proxy is off or cannot be read.
 */
export const Exceptions = Context.Reference<Effect.Effect<string | undefined>>(
  "t3/process/windowsSystemProxy/Exceptions",
  {
    defaultValue: () => Effect.promise(() => readNativeExceptions().catch(() => undefined)),
  },
);
