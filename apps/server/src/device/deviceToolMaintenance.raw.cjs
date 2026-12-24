// oxlint-disable t3code/no-global-process-runtime -- This script runs on the device host without T3 dependencies.
const maintenanceFs = require("node:fs");
const maintenancePath = require("node:path");
const maintenanceAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
};
async function withToolMaintenance(root, operation) {
  maintenanceFs.mkdirSync(root, { recursive: true });
  const lock = maintenancePath.join(root, ".maintenance-lock");
  const nonce = require("node:crypto").randomUUID();
  const ownerFile = process.pid + "." + nonce + ".json";
  const candidate = lock + "." + nonce;
  const holder = { pid: process.pid };
  const deadline = Date.now() + 30000;
  const removeEmptyLock = () => {
    try {
      maintenanceFs.rmdirSync(lock);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
    }
  };
  maintenanceFs.mkdirSync(candidate);
  try {
    maintenanceFs.writeFileSync(maintenancePath.join(candidate, ownerFile), JSON.stringify(holder));
    while (true) {
      try {
        // Publish a populated directory atomically; rename cannot replace another populated lock.
        maintenanceFs.renameSync(candidate, lock);
        break;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
        let files = [];
        try {
          files = maintenanceFs.readdirSync(lock);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        if (files.length === 1) {
          const previousFile = maintenancePath.join(lock, files[0]);
          let previous;
          try {
            previous = JSON.parse(maintenanceFs.readFileSync(previousFile, "utf8"));
          } catch {}
          if (
            Number.isSafeInteger(previous?.pid) &&
            previous.pid > 0 &&
            !maintenanceAlive(previous.pid)
          ) {
            // The unique filename belongs only to that owner. Never unlink a replacement owner's file.
            try {
              maintenanceFs.unlinkSync(previousFile);
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
          }
        }
        // A concurrent acquirer publishes its owner file with the directory, so this cannot remove it.
        removeEmptyLock();
        if (Date.now() >= deadline)
          throw Error(
            "Device tool maintenance is locked. Retry when the other operation finishes.",
            { cause: error },
          );
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    try {
      return operation();
    } finally {
      maintenanceFs.unlinkSync(maintenancePath.join(lock, ownerFile));
      removeEmptyLock();
    }
  } finally {
    maintenanceFs.rmSync(candidate, { recursive: true, force: true });
  }
}
// oxlint-disable-next-line no-unused-vars -- The command appended by the device host calls this function.
function pruneTools(root, specs, flat) {
  return withToolMaintenance(root, () => {
    // Keep installs used by any running helper, including older T3 releases.
    const scan =
      process.platform === "win32"
        ? require("node:child_process").spawnSync(
            (process.env.SystemRoot || process.env.windir || "C:\\Windows") +
              "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine",
            ],
            { encoding: "utf8", timeout: 10000 },
          )
        : require("node:child_process").spawnSync("ps", ["-ax", "-o", "command="], {
            encoding: "utf8",
            timeout: 10000,
          });
    if (scan.status !== 0 || !scan.stdout) return;
    for (const [name, required] of specs) {
      const parent = flat ? root : maintenancePath.join(root, name);
      let names;
      try {
        names = maintenanceFs.readdirSync(parent);
      } catch {
        continue;
      }
      const completed = [];
      for (const item of names) {
        const version = flat
          ? item.startsWith(name + "@")
            ? item.slice(name.length + 1)
            : ""
          : item;
        if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) continue;
        const directory = maintenancePath.join(parent, item);
        try {
          if (!maintenanceFs.lstatSync(directory).isDirectory()) continue;
          if (
            maintenanceFs
              .readFileSync(maintenancePath.join(directory, ".install-complete"), "utf8")
              .trim() !== version
          )
            continue;
          completed.push({
            version,
            directory,
            modified: maintenanceFs.statSync(maintenancePath.join(directory, ".install-complete"))
              .mtimeMs,
          });
        } catch {}
      }
      // Never prune until the required install has completed. Retain the last other successful install.
      if (!completed.some((value) => value.version === required)) continue;
      const previous = completed
        .filter((value) => value.version !== required)
        .sort(
          (a, b) =>
            b.modified - a.modified || b.version.localeCompare(a.version, "en", { numeric: true }),
        )[0]?.version;
      for (const { version, directory } of completed) {
        if (
          version === required ||
          version === previous ||
          scan.stdout.includes(directory + maintenancePath.sep)
        )
          continue;
        maintenanceFs.rmSync(directory, { recursive: true, force: true });
      }
    }
  });
}
