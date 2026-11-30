// Run on Linux with a release server binary. Each row uses new state and the host page cache.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { sealedEnv } from "../sealed-env.mjs";

if (!process.argv[2]) throw new Error("usage: node tools/bench/startup.mjs <server-binary>");
const binary = resolve(process.argv[2]);

for (let sample = 1; sample <= 10; sample++) {
  const root = mkdtempSync(join(tmpdir(), "conn-bench-startup-"));
  try {
    const env = sealedEnv(root);
    const args = ["serve", "--host", "127.0.0.1", "--port", "0", "--no-browser", "--state-dir", join(root, "state")];
    const start = performance.now();
    const server = spawn(binary, args, { cwd: root, env, stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(server, "exit");
    // Observe spawn errors even if they arrive before the stdout loop finishes.
    exited.catch(() => {});
    const timeout = setTimeout(() => server.kill("SIGKILL"), 20_000);
    try {
      let ready = false;
      for await (const line of createInterface({ input: server.stdout })) {
        const origin = /^conn-server listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
        if (!origin) continue;
        const response = await fetch(origin + "/.well-known/t3/environment");
        if (!response.ok || !(await response.json()).environmentId) throw new Error("invalid readiness response");
        const startupMs = performance.now() - start;
        await sleep(1000);
        const rollup = readFileSync(`/proc/${server.pid}/smaps_rollup`, "utf8");
        const kib = (key) => {
          const match = new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(rollup);
          if (!match) throw new Error(`missing ${key} in smaps_rollup`);
          return Number(match[1]);
        };
        console.log(JSON.stringify({ sample, startupMs, rssKiB: kib("Rss"), pssAnonKiB: kib("Pss_Anon") }));
        ready = true;
        break;
      }
      if (!ready) throw new Error("server exited before readiness");
    } finally {
      server.kill("SIGTERM");
      try {
        const [code, signal] = await exited;
        if (code !== 0) throw new Error(`server exit ${signal ?? code}`);
      } finally {
        clearTimeout(timeout);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
