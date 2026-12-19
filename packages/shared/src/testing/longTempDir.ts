// oxlint-disable effecttsgo/node-builtin-import -- runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

// On macOS, spawned processes report /private/var even when TMPDIR starts with /var.
// oxlint-disable-next-line t3code/no-global-process-runtime -- test bootstrap needs the real host before Effect is loaded.
if (process.platform === "darwin") {
  process.env.TMPDIR = NodeFS.realpathSync.native(NodeOS.tmpdir());
}

// Windows runner temp paths use 8.3 names; canonicalize to long names before equality checks.
// oxlint-disable-next-line t3code/no-global-process-runtime -- test bootstrap needs the real host before Effect is loaded.
if (process.platform === "win32") {
  try {
    const longForm = NodeFS.realpathSync.native(NodeOS.tmpdir());
    process.env.TEMP = longForm;
    process.env.TMP = longForm;
  } catch {}
}
