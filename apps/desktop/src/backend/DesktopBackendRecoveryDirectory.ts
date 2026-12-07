// @effect-diagnostics nodeBuiltinImport:off - Main and the standalone recovery worker share these ownership checks.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

const RECOVERY_DIRECTORY_NAME = "context-agent-desktop-backend-recovery";

export function ownsPrivateFile(info: { readonly uid: number; readonly mode: number }): boolean {
  return info.uid === NodeProcess.getuid?.() && (info.mode & 0o077) === 0;
}

export function recoveryDirectory(appDataDirectory: string) {
  // Keep records on the system volume even if the T3 home or app lives on removable storage.
  const directoryPath = NodePath.join(appDataDirectory, RECOVERY_DIRECTORY_NAME);

  const verify = async () => {
    const info = await NodeFSP.lstat(directoryPath);
    if (!info.isDirectory() || !ownsPrivateFile(info)) {
      throw new Error("Backend recovery records must be in an owner-only directory");
    }
  };

  return {
    path: directoryPath,
    verify,
    async hasNoPendingRecords(): Promise<boolean> {
      try {
        await verify();
        await using dir = await NodeFSP.opendir(directoryPath, { bufferSize: 1 });
        return (await dir.read()) === null;
      } catch (error) {
        // Defer every anomaly (permissions, symlink, I/O error) to the isolated recovery worker.
        return (error as NodeJS.ErrnoException)?.code === "ENOENT";
      }
    },
  };
}
