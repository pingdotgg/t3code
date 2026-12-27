import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { bridge } from "./agents.mjs";
import { Invalid } from "./study.mjs";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node entry point runs outside the Effect host.
const platform = NodeOS.platform();
process.umask(0o077);
const home = NodePath.resolve(
  process.env.KEPLER_HOME || NodePath.join(NodeOS.homedir(), ".kepler"),
);
const host = bridge(home);
let child;
let closing = false;
function stop() {
  closing = true;
  child?.kill();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

const desktop = process.argv.includes("--desktop");
const stopFile = NodePath.join(home, "stop-desktop");
if (process.argv.includes("--stop")) {
  if (NodeFS.existsSync(home) && !NodeFS.existsSync(stopFile))
    NodeFS.writeFileSync(stopFile, "stop", { flag: "wx", mode: 0o600 });
  process.exit(0);
}
async function openWorkspace() {
  const link = (await host.pair()).match(
    /http:\/\/127\.0\.0\.1:4467\/pair#token=[A-Za-z0-9._~-]+(?=\s|$)/,
  )?.[0];
  if (!link) throw new Invalid("Cannot locate the one-time pairing link.");
  if (!desktop) {
    console.log(
      "Open this private, one-time link in your browser. Keep this terminal open.\n" + link,
    );
    console.log("Use Settings → Providers for sign-in. Press Ctrl+C to stop.");
    return;
  }
  const launcher =
    platform === "win32" ? "rundll32.exe" : platform === "darwin" ? "/usr/bin/open" : "xdg-open";
  const args = platform === "win32" ? ["url.dll,FileProtocolHandler", link] : [link];
  await new Promise((resolve, reject) => {
    NodeChildProcess.execFile(launcher, args, { timeout: 30000 }, (error) =>
      error ? reject(error) : resolve(),
    );
  });
}
try {
  console.log("Kepler · Starting the research workspace…");
  if (desktop) {
    // Pair only through the host registered to this profile.
    try {
      await openWorkspace();
      process.exit(0);
    } catch {
      // No running host for this profile yet.
    }
  }
  if (desktop) NodeFS.rmSync(stopFile, { force: true });
  child = await host.start();
  if (desktop) {
    const watcher = setInterval(() => {
      if (NodeFS.existsSync(stopFile)) {
        clearInterval(watcher);
        stop();
      }
    }, 1000);
    watcher.unref();
  }
  child.once("exit", () => {
    if (!closing) {
      console.error("Kepler host stopped.");
      process.exitCode = 1;
    }
  });
  if (closing) stop();
  else {
    await host.prepareResearch();
    await openWorkspace();
  }
} catch (error) {
  if (!closing) {
    console.error(
      error instanceof Invalid
        ? error.message
        : "Could not open Kepler. Check the build, port 4467 and the host logs.",
    );
    process.exitCode = 1;
  }
  stop();
}
