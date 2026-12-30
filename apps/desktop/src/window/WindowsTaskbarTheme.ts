import * as Electron from "electron";

const HKEY_CURRENT_USER = -2147483647;
const RRF_RT_REG_DWORD = 0x10;
const PERSONALIZE_KEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";

async function loadTaskbarReader() {
  const koffi = await import("koffi");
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
  return () => {
    const data = Buffer.alloc(4);
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(data.length);
    const status: number = getValue(
      HKEY_CURRENT_USER,
      PERSONALIZE_KEY,
      "SystemUsesLightTheme",
      RRF_RT_REG_DWORD,
      null,
      data,
      bytes,
    );
    return status === 0 && data.readUInt32LE() === 1;
  };
}

export function watchWindowsTaskbarTheme(onChange: (isLight: boolean) => void) {
  let isLight: (() => boolean) | null = null;
  let closed = false;
  const report = () => {
    if (!closed && isLight !== null) onChange(isLight());
  };
  Electron.nativeTheme.on("updated", report);
  void loadTaskbarReader().then(
    (reader) => {
      isLight = reader;
      report();
    },
    () => undefined,
  );
  return {
    stop: () => {
      closed = true;
      Electron.nativeTheme.removeListener("updated", report);
    },
  };
}
