import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { bridge } from "./agents.mjs";
import { Invalid } from "./study.mjs";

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

try {
  console.log("Kepler · Starting the research workspace…");
  child = await host.start();
  child.once("exit", () => {
    if (!closing) {
      console.error("Kepler host stopped.");
      process.exitCode = 1;
    }
  });
  if (closing) stop();
  else {
    await host.prepareResearch();
    const link = (await host.pair()).match(/http:\/\/127\.0\.0\.1:4467\/pair#token=[^\s]+/)?.[0];
    if (!link) throw new Invalid("Cannot locate the one-time pairing link.");
    console.log(
      "Open this private, one-time link in your browser. Keep this terminal open.\n" + link,
    );
    console.log("Use Settings → Providers for sign-in. Press Ctrl+C to stop.");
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
