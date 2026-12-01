// @effect-diagnostics nodeBuiltinImport:off - runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as HostProcess from "../HostProcess.ts";

// Git and subprocess cwd resolve symlinks and Windows 8.3 names in temporary paths.
try {
  const longForm = NodeFS.realpathSync.native(NodeOS.tmpdir());
  if (HostProcess.Platform.defaultValue() === "win32") {
    process.env.TEMP = longForm;
    process.env.TMP = longForm;
  } else {
    process.env.TMPDIR = longForm;
  }
} catch {}
