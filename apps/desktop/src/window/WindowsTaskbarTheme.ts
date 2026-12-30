import * as Electron from "electron";

const HKEY_CURRENT_USER = -2147483647;
const WM_SETTINGCHANGE = 0x001a;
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
  let readIsLight: (() => boolean) | null = null;
  let current: boolean | null = null;
  let closed = false;
  const report = () => {
    if (closed || readIsLight === null) return;
    const isLight = readIsLight();
    if (isLight === current) return;
    current = isLight;
    onChange(isLight);
  };
  const hook = (window: Electron.BrowserWindow) => {
    window.hookWindowMessage(WM_SETTINGCHANGE, report);
    report();
  };
  const onWindowCreated = (_event: Electron.Event, window: Electron.BrowserWindow) => hook(window);
  Electron.app.on("browser-window-created", onWindowCreated);
  Electron.BrowserWindow.getAllWindows().forEach(hook);
  void loadTaskbarReader().then(
    (reader) => {
      readIsLight = reader;
      report();
    },
    () => undefined,
  );
  return {
    stop: () => {
      closed = true;
      Electron.app.removeListener("browser-window-created", onWindowCreated);
      for (const window of Electron.BrowserWindow.getAllWindows()) {
        window.unhookWindowMessage(WM_SETTINGCHANGE);
      }
    },
  };
}
