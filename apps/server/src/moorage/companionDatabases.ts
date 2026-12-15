// oxlint-disable effecttsgo/node-builtin-import -- runs inside the service launcher, which uses Node built-ins without Effect
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/** Moorage Next's own databases, which sit beside T3 Code's: `moorage.sqlite`, `moorage-*.sqlite`. */
const COMPANION = /^moorage(?:-[\w-]+)?\.sqlite$/;
const SUFFIXES = ["", "-wal", "-shm"] as const;

/** The launcher's own copy and sync, so these files are saved exactly as T3 Code's is. */
export interface DatabaseFileOps {
  readonly copy: (source: string, destination: string, signal?: AbortSignal) => Promise<void>;
  readonly syncFile: (path: string) => Promise<void>;
  readonly syncDirectory: (path: string) => Promise<void>;
}

const exists = (path: string) =>
  NodeFSP.access(path).then(
    () => true,
    () => false,
  );

const resolved = (path: string) => NodeFSP.realpath(path).catch(() => path);

/** Beside T3 Code's backup of the same update, and removed with it. */
const companionsDir = (backupDir: string) => `${backupDir}.moorage`;

/**
 * Saves our databases while the server is stopped, once per update: a restarted trial may already
 * have changed them. A newer release that changed one would otherwise leave the old one unable to
 * open it after the update is undone.
 */
export async function backupCompanionDatabases(
  dbPath: string,
  backupDir: string,
  ops: DatabaseFileOps,
  signal?: AbortSignal,
): Promise<void> {
  const target = companionsDir(backupDir);
  if (await exists(target)) return;
  const staging = `${target}.staging`;
  await NodeFSP.rm(staging, { recursive: true, force: true });
  await NodeFSP.mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    const folder = NodePath.dirname(dbPath);
    for (const name of await NodeFSP.readdir(folder)) {
      if (!COMPANION.test(name)) continue;
      const source = await resolved(NodePath.join(folder, name));
      for (const suffix of SUFFIXES) {
        signal?.throwIfAborted();
        if (!(await exists(`${source}${suffix}`))) continue;
        const copy = NodePath.join(staging, `${name}${suffix}`);
        await ops.copy(`${source}${suffix}`, copy, signal);
        await ops.syncFile(copy);
      }
    }
    await NodeFSP.rename(staging, target);
    await ops.syncDirectory(NodePath.dirname(target));
  } catch (cause) {
    await NodeFSP.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

/** Puts back what was saved. A database the trial made new stays: the old release never opens it. */
export async function restoreCompanionDatabases(
  dbPath: string,
  backupDir: string,
  ops: DatabaseFileOps,
): Promise<void> {
  const saved = companionsDir(backupDir);
  if (!(await exists(saved))) return;
  const folder = NodePath.dirname(dbPath);
  const names = (await NodeFSP.readdir(saved)).filter((name) => COMPANION.test(name));
  for (const name of names) {
    const live = await resolved(NodePath.join(folder, name));
    for (const suffix of SUFFIXES) {
      const copy = NodePath.join(saved, `${name}${suffix}`);
      if (await exists(copy)) {
        await ops.copy(copy, `${live}${suffix}`);
        await ops.syncFile(`${live}${suffix}`);
      } else {
        await NodeFSP.rm(`${live}${suffix}`, { force: true });
      }
    }
    await ops.syncDirectory(NodePath.dirname(live));
  }
}

export async function discardCompanionDatabases(backupDir: string): Promise<void> {
  const saved = companionsDir(backupDir);
  for (const path of [saved, `${saved}.staging`]) {
    await NodeFSP.rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}
