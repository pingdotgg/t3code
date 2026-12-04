#!/usr/bin/env node
// Thin wrapper around `bt trace` for hosts without the `t3` CLI. `bt` owns braintrust.json.
import * as NodeChildProcess from "node:child_process";

const AGENTS = ["claude", "codex"];
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

const action = args.includes("--disable")
  ? "disable"
  : args.includes("--status")
    ? "doctor"
    : "enable";
const project = flag("--project") ?? process.env.BRAINTRUST_PROJECT ?? "";
const agents = (flag("--agents") ?? AGENTS.join(","))
  .split(",")
  .map((agent) => agent.trim().toLowerCase())
  .filter((agent) => AGENTS.includes(agent));

if (action === "enable" && project.trim() === "") {
  console.error("Missing --project or BRAINTRUST_PROJECT.");
  process.exit(1);
}

const env = {
  ...process.env,
  BRAINTRUST_API_URL: process.env.BRAINTRUST_API_URL ?? "https://api-eu.braintrust.dev",
};

let failed = false;
for (const agent of agents) {
  const btArgs = ["trace", action, agent, ...(action === "enable" ? ["--project", project] : [])];
  const result = NodeChildProcess.spawnSync("bt", btArgs, {
    stdio: "inherit",
    env,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node script outside Effect runtime
    shell: process.platform === "win32",
  });
  if (result.error) {
    console.error("`bt` not found. Install it with `npm i -g @braintrust/bt`.");
    process.exit(1);
  }
  failed ||= result.status !== 0;
}
process.exit(failed ? 1 : 0);
