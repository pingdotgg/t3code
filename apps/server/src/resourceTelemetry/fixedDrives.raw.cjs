// oxlint-disable unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
const { parentPort, workerData } = require("node:worker_threads");
const DRIVE_FIXED = 3;
const VOLUME_NAME_MAX_CHARS = 261;

try {
  const koffi = require(workerData.koffiModulePath);
  const kernel32 = koffi.load("kernel32.dll");
  const GetLogicalDrives = kernel32.func("__stdcall", "GetLogicalDrives", "uint32", []);
  const GetDriveTypeW = kernel32.func("__stdcall", "GetDriveTypeW", "uint32", ["str16"]);
  const GetVolumeInformationW = kernel32.func("__stdcall", "GetVolumeInformationW", "int", [
    "str16",
    koffi.out(koffi.pointer("uint16")),
    "uint32",
    "void *",
    "void *",
    "void *",
    "void *",
    "uint32",
  ]);

  const mask = GetLogicalDrives();
  if (!Number.isFinite(mask) || mask === 0) {
    parentPort.postMessage(null);
  } else {
    const volumeNameBuf = Buffer.alloc(VOLUME_NAME_MAX_CHARS * 2);
    const drives = [];
    let fixedDriveCount = 0;

    for (let index = 0; index < 26; index++) {
      if ((mask & (1 << index)) === 0) continue;
      const letter = String.fromCharCode(65 + index);
      const root = letter + ":\\";
      if (GetDriveTypeW(root) !== DRIVE_FIXED) continue;
      fixedDriveCount++;

      volumeNameBuf.fill(0);
      const ok = GetVolumeInformationW(
        root,
        volumeNameBuf,
        VOLUME_NAME_MAX_CHARS,
        null,
        null,
        null,
        null,
        0,
      );
      if (ok === 0) continue;

      let length = 0;
      while (length < VOLUME_NAME_MAX_CHARS && volumeNameBuf.readUInt16LE(length * 2) !== 0) {
        length++;
      }
      const label = volumeNameBuf.toString("utf16le", 0, length * 2).trim();
      drives.push({ mount: root, label });
    }

    parentPort.postMessage(fixedDriveCount > 0 && drives.length === 0 ? null : drives);
  }
} catch {
  parentPort.postMessage(null);
}
