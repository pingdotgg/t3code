// oxlint-disable effecttsgo/node-builtin-import -- Shared with the standalone launcher, which has no Effect runtime.
// oxlint-disable effecttsgo/global-timers -- Bounded cross-process lease acquisition in the standalone launcher.
// oxlint-disable effecttsgo/global-date -- The standalone launcher has no Effect clock for its acquisition deadline.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Coarse boot time: a lease from an earlier boot is dead even when its PID is live again.
const bootEpochSeconds = () => Math.round(Date.now() / 1000 - NodeOS.uptime());

/** Serialize durable selection and unit writes, never manager stop/start commands. */
export async function acquireServiceSelectionLock(
  selectionPath: string,
  options?: { readonly waitForRetry?: () => Promise<void> },
): Promise<() => void> {
  const waitForRetry =
    options?.waitForRetry ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
  const directory = NodePath.dirname(selectionPath);
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = selectionPath + ".selection-lock";
  const owner = `${process.pid}.${bootEpochSeconds()}.${NodeCrypto.randomUUID()}`;
  const candidate = `${lock}.${owner}`;
  const deadline = Date.now() + 30_000;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const windows = NodeOS.platform() === "win32";
  const removeEmptyLock = () => {
    try {
      NodeFS.rmdirSync(lock);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code) &&
        !(windows && ["EBUSY", "EPERM", "EACCES"].includes(code))
      )
        throw error;
    }
  };
  // Windows refuses access to a folder or file that another process is deleting.
  const deletePending = (error: unknown) =>
    windows && ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");
  // The first refusal of an unbroken run, reported if Windows is still refusing at the deadline.
  type Refusal = { readonly error: unknown } | null;
  let refused: Refusal = null;
  NodeFS.mkdirSync(candidate, { mode: 0o700 });
  try {
    NodeFS.writeFileSync(NodePath.join(candidate, owner), "", { mode: 0o600 });
    while (true) {
      try {
        // Publish the owner atomically; rename cannot replace another populated directory.
        NodeFS.renameSync(candidate, lock);
        return () => {
          NodeFS.unlinkSync(NodePath.join(lock, owner));
          removeEmptyLock();
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        // Windows MoveFileExW fails with EPERM/EACCES when the target directory already exists.
        const contended =
          code === "EEXIST" ||
          code === "ENOTEMPTY" ||
          (windows && (code === "EPERM" || code === "EACCES"));
        if (!contended) throw error;
      }
      let refusal: Refusal = null;
      let owners: string[] = [];
      try {
        owners = NodeFS.readdirSync(lock);
      } catch (error) {
        // A Windows rename can fail with EPERM while no lock exists; keep the deadline and delay.
        if (deletePending(error)) refusal = { error };
        else if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (owners.length === 1) {
        const previous = owners[0]!;
        const [pidText, bootText] = previous.split(".");
        const pid = Number(pidText);
        if (!Number.isSafeInteger(pid) || pid <= 0)
          throw new Error(`Invalid service selection lock owner at ${lock}.`);
        const ownerBoot = Number(bootText);
        const fromEarlierBoot =
          Number.isSafeInteger(ownerBoot) && Math.abs(ownerBoot - bootEpochSeconds()) > 60;
        let dead = fromEarlierBoot;
        if (!dead) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ESRCH" && code !== "EPERM") throw error;
            dead = code === "ESRCH";
          }
        }
        if (dead) {
          // Remove only this dead owner's unique file, never a replacement owner's.
          try {
            NodeFS.unlinkSync(NodePath.join(lock, previous));
          } catch (error) {
            if (deletePending(error)) refusal = { error };
            else if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      }
      refused = refusal && (refused ?? refusal);
      removeEmptyLock();
      if (Date.now() >= deadline) {
        if (refused !== null) throw refused.error;
        throw new Error(
          `Service selection is locked at ${lock}. Retry when the other operation finishes.`,
        );
      }
      await waitForRetry();
    }
  } finally {
    NodeFS.rmSync(candidate, { recursive: true, force: true });
  }
}
