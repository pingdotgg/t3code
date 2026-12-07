// @effect-diagnostics nodeBuiltinImport:off - Runs the generated launcher against real server processes on loopback ports.
// @effect-diagnostics globalFetch:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { buildRemoteLaunchScript } from "./tunnel.ts";

// A stand-in for `t3 serve`: it publishes its environment id and runtime record the way the real
// server does, and can be told to lose its port to another server just before it binds.
const FAKE_SERVER = `import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
if (args[0] !== "serve") process.exit(1);
const port = Number(flag("--port"));
const baseDir = flag("--base-dir");
const userdata = path.join(baseDir, "userdata");
fs.mkdirSync(userdata, { recursive: true });
fs.appendFileSync(process.env.FAKE_PIDS, process.pid + "\\n");
fs.appendFileSync(path.join(baseDir, "starts"), port + "\\n");
const idFile = path.join(userdata, "environment-id");
const ensureId = () => {
  if (!fs.existsSync(idFile)) fs.writeFileSync(idFile, randomUUID() + "\\n");
};
const childEnv = (home) => {
  const env = { ...process.env, HOME: home };
  for (const key of Object.keys(env)) if (key.startsWith("FAKE_") && key !== "FAKE_PIDS") delete env[key];
  return env;
};
const listening = () =>
  new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ port, host: "127.0.0.1" });
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => setTimeout(attempt, 20));
    };
    attempt();
  });

if (process.env.FAKE_CRASH === "1") {
  console.error("boom");
  process.exit(1);
}
const lostMarker = path.join(baseDir, "lost-once");
const loses = process.env.FAKE_LOSE === "always" || (process.env.FAKE_LOSE === "once" && !fs.existsSync(lostMarker));
if (loses) {
  fs.writeFileSync(lostMarker, "");
  if (process.env.FAKE_PEER_LAUNCH) {
    const peerHome = process.env.FAKE_PEER_HOME;
    const result = spawnSync("/bin/sh", [process.env.FAKE_PEER_LAUNCH, process.env.FAKE_PEER_KEY], {
      env: childEnv(peerHome),
      encoding: "utf8",
    });
    fs.writeFileSync(path.join(peerHome, "report"), result.stdout + result.stderr);
  } else {
    const squatter = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", process.env.FAKE_SQUAT_BASE],
      { env: childEnv(process.env.HOME), detached: true, stdio: "ignore" },
    );
    squatter.unref();
    await listening();
  }
}
if (process.env.FAKE_ID_AFTER_LISTEN !== "1") ensureId();
const server = http.createServer((_request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ environmentId: fs.readFileSync(idFile, "utf8").trim() }));
});
server.once("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  ensureId();
  fs.writeFileSync(
    path.join(userdata, "server-runtime.json"),
    JSON.stringify({ pid: process.pid, port, origin: "http://127.0.0.1:" + port }),
  );
  console.log("listening");
});
`;

const STATE_KEY = "race-target";

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "remote launcher port race",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-launcher-race-"));
    const fakeServer = NodePath.join(root, "fake-server.mjs");
    const pidsFile = NodePath.join(root, "pids");
    const launchScript = NodePath.join(root, "launch.sh");
    NodeFS.writeFileSync(fakeServer, FAKE_SERVER);
    NodeFS.writeFileSync(pidsFile, "");
    NodeFS.writeFileSync(launchScript, buildRemoteLaunchScript({ nodeScriptPath: fakeServer }));

    afterAll(() => {
      for (const line of NodeFS.readFileSync(pidsFile, "utf8").split("\n")) {
        const pid = Number(line);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        // Only a process still running this test's fake server; the pid may have been reused.
        const cmdline = `/proc/${pid}/cmdline`;
        if (
          NodeFS.existsSync(cmdline) &&
          !NodeFS.readFileSync(cmdline, "utf8").includes(fakeServer)
        )
          continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      NodeFS.rmSync(root, { recursive: true, force: true });
    });

    let homes = 0;
    const makeHome = (state?: {
      readonly port: number;
      readonly pid?: number;
      managed?: string;
    }) => {
      const home = NodePath.join(root, `home-${(homes += 1)}`);
      const stateDir = NodePath.join(home, ".t3/ssh-launch", STATE_KEY);
      NodeFS.mkdirSync(stateDir, { recursive: true });
      if (state) {
        NodeFS.writeFileSync(NodePath.join(stateDir, "port"), `${state.port}\n`);
        if (state.pid !== undefined)
          NodeFS.writeFileSync(NodePath.join(stateDir, "pid"), `${state.pid}\n`);
        if (state.managed)
          NodeFS.writeFileSync(NodePath.join(stateDir, "managed"), `${state.managed}\n`);
      }
      return home;
    };

    const environmentIdOf = (home: string) =>
      NodeFS.readFileSync(NodePath.join(home, ".t3/userdata/environment-id"), "utf8").trim();

    const startsOf = (home: string) =>
      NodeFS.readFileSync(NodePath.join(home, ".t3/starts"), "utf8").trim().split("\n").map(Number);

    const freePort = () =>
      new Promise<number>((resolve, reject) => {
        const server = NodeNet.createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          server.close(() =>
            typeof address === "object" && address
              ? resolve(address.port)
              : reject(new Error("no port")),
          );
        });
      });

    const launch = (home: string, env: Record<string, string> = {}) =>
      new Promise<{
        readonly status: number | null;
        readonly stdout: string;
        readonly stderr: string;
      }>((resolve) => {
        const child = NodeChildProcess.spawn("/bin/sh", ["-s", "--", STATE_KEY], {
          env: {
            HOME: home,
            PATH: `${NodePath.dirname(process.execPath)}:/usr/bin:/bin`,
            FAKE_PIDS: pidsFile,
            ...env,
          },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (status) => resolve({ status, stdout, stderr }));
        child.stdin.end(NodeFS.readFileSync(launchScript, "utf8"));
      });

    const reportedPort = (result: {
      readonly status: number | null;
      readonly stdout: string;
      readonly stderr: string;
    }) => {
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.trim().split("\n");
      return (JSON.parse(lines[lines.length - 1] ?? "") as { remotePort: number }).remotePort;
    };

    const answeringEnvironmentId = async (port: number) => {
      const response = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`);
      return ((await response.json()) as { environmentId: string }).environmentId;
    };

    const startForeignServer = async (port: number) => {
      const base = NodePath.join(makeHome(), ".t3");
      const child = NodeChildProcess.spawn(
        process.execPath,
        [fakeServer, "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base],
        { env: { FAKE_PIDS: pidsFile }, detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      await new Promise((resolve) => child.stdout.once("data", resolve));
      child.stdout.destroy();
      child.unref();
      return NodeFS.readFileSync(NodePath.join(base, "userdata/environment-id"), "utf8").trim();
    };

    it("two homes racing for one port each end on their own server", async () => {
      const port = await freePort();
      const homeA = makeHome({ port });
      const homeB = makeHome({ port });

      // B picks the port first; A's launcher then takes it before B's server binds.
      const resultB = await launch(homeB, {
        FAKE_LOSE: "once",
        FAKE_PEER_LAUNCH: launchScript,
        FAKE_PEER_HOME: homeA,
        FAKE_PEER_KEY: STATE_KEY,
      });
      const reportA = NodeFS.readFileSync(NodePath.join(homeA, "report"), "utf8");
      const portA = reportedPort({ status: 0, stdout: reportA, stderr: reportA });
      const portB = reportedPort(resultB);

      assert.equal(portA, port);
      assert.notEqual(portB, portA);
      assert.equal(startsOf(homeB)[0], port);
      assert.equal(await answeringEnvironmentId(portA), environmentIdOf(homeA));
      assert.equal(await answeringEnvironmentId(portB), environmentIdOf(homeB));
    });

    it("retries on a higher port when its server exits with EADDRINUSE before any identity exists", async () => {
      const port = await freePort();
      const home = makeHome({ port });
      const result = await launch(home, {
        FAKE_LOSE: "once",
        FAKE_SQUAT_BASE: NodePath.join(makeHome(), ".t3"),
        FAKE_ID_AFTER_LISTEN: "1",
      });
      const reported = reportedPort(result);

      assert.isAbove(reported, port);
      assert.equal(await answeringEnvironmentId(reported), environmentIdOf(home));
      assert.deepEqual(startsOf(home), [port, reported]);
    });

    it("gives up after 5 lost ports and names the range it tried", async () => {
      const port = await freePort();
      const home = makeHome({ port });
      const result = await launch(home, {
        FAKE_LOSE: "always",
        FAKE_SQUAT_BASE: NodePath.join(makeHome(), ".t3"),
      });

      assert.notEqual(result.status, 0);
      assert.notInclude(result.stdout, "remotePort");
      const starts = startsOf(home);
      assert.lengthOf(starts, 5);
      assert.equal(starts[0], port);
      for (let index = 1; index < starts.length; index += 1) {
        assert.isAbove(starts[index] ?? 0, starts[index - 1] ?? 0);
      }
      assert.include(result.stderr, String(starts[0]));
      assert.include(result.stderr, String(starts[4]));
    });

    it("does not retry when its server exits for another reason", async () => {
      const port = await freePort();
      const home = makeHome({ port });
      const result = await launch(home, { FAKE_CRASH: "1" });

      assert.notEqual(result.status, 0);
      assert.include(result.stderr, "did not become ready");
      assert.include(result.stderr, "boom");
      assert.deepEqual(startsOf(home), [port]);
    });

    it.each([
      { name: "a managed record whose server is gone", managed: "managed", dead: true },
      { name: "an external record", managed: "external", dead: false },
    ])(
      "does not report a recorded port another environment answers on ($name)",
      async ({ managed, dead }) => {
        const port = await freePort();
        const foreignId = await startForeignServer(port);
        const deadPid = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
        const home = makeHome({ port, managed, ...(dead ? { pid: deadPid } : {}) });

        const reported = reportedPort(await launch(home));

        assert.notEqual(reported, port);
        assert.equal(await answeringEnvironmentId(port), foreignId);
        assert.equal(await answeringEnvironmentId(reported), environmentIdOf(home));
      },
    );
  },
);
