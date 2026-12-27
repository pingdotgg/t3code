import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

const HKEY_CURRENT_USER = -0x7fffffff;
const INTERNET_SETTINGS = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const RRF_RT_REG_SZ = 0x2;
const RRF_RT_REG_DWORD = 0x10;

function loadReader() {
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
  return (name: string, type: number, capacity: number) => {
    const data = Buffer.alloc(capacity);
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(capacity);
    const status = getValue(HKEY_CURRENT_USER, INTERNET_SETTINGS, name, type, null, data, bytes);
    return status === 0 ? data.subarray(0, bytes.readUInt32LE()) : undefined;
  };
}

let reader: ReturnType<typeof loadReader> | undefined;

/** The `;`-separated exceptions of the user's Windows system proxy. Undefined when it is off. */
export function readWindowsSystemProxyExceptions(): string | undefined {
  try {
    reader ??= loadReader();
    if (!reader("ProxyEnable", RRF_RT_REG_DWORD, 4)?.readUInt32LE()) return undefined;
    const exceptions = reader("ProxyOverride", RRF_RT_REG_SZ, 64 * 1024);
    return exceptions?.toString("utf16le").replace(/\0.*$/s, "") ?? "";
  } catch {
    return undefined;
  }
}
