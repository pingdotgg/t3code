// oxlint-disable effecttsgo/node-builtin-import -- entrypoint detection is a Node filesystem boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { renderBootServiceUnit } from "./cloud/bootService.ts";

const binPath = NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url));
const isLinux = HostProcess.Platform.defaultValue() === "linux";

const makeTempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-entrypoint-test-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

describe("t3 CLI", () => {
  it.skipIf(!isLinux)("sets /proc/<pid>/comm to t3 without overwriting /proc/<pid>/cmdline", () => {
    const dir = makeTempDir();
    const probePath = NodePath.join(dir, "probe.mjs");
    const outputPath = NodePath.join(dir, "proc.json");
    NodeFS.writeFileSync(
      probePath,
      [
        'import * as NodeFS from "node:fs";',
        'process.on("exit", () => {',
        "  NodeFS.writeFileSync(",
        "    process.env.T3_ENTRYPOINT_PROBE_OUT,",
        "    JSON.stringify({",
        '      comm: NodeFS.readFileSync(`/proc/${process.pid}/comm`, "utf8").trim(),',
        '      cmdline: NodeFS.readFileSync(`/proc/${process.pid}/cmdline`, "utf8")',
        '        .split("\\0")',
        "        .filter((arg) => arg.length > 0),",
        "    }),",
        "  );",
        "});",
      ].join("\n"),
    );

    const cliArgs = ["serve", "--host", "127.0.0.1", "--port", "3773", "--help"];
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      ["--import", NodeURL.pathToFileURL(probePath).href, binPath, ...cliArgs],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          T3_ENTRYPOINT_PROBE_OUT: outputPath,
        },
      },
    );

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const proc = JSON.parse(NodeFS.readFileSync(outputPath, "utf8")) as {
      comm: string;
      cmdline: string[];
    };
    expect(proc.comm).toBe("t3");
    expect(proc.cmdline.slice(-cliArgs.length - 1)).toEqual([binPath, ...cliArgs]);
    expect(proc.cmdline.join(" ")).toMatch(/ serve --host 127\.0\.0\.1 --port \d+/);
  });

  // regression: #62813
  it.skipIf(!isLinux)("doctor restarts the service when its terminal hangs up", () => {
    const dir = makeTempDir();
    const baseDir = NodePath.join(dir, "t3-home");
    const stateDir = NodePath.join(baseDir, "userdata");
    const binDir = NodePath.join(dir, "bin");
    const unitPath = NodePath.join(dir, ".config", "systemd", "user", "t3code.service");
    const calls = NodePath.join(dir, "calls.log");
    for (const path of [stateDir, binDir, NodePath.dirname(unitPath)]) {
      NodeFS.mkdirSync(path, { recursive: true });
    }
    const database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"));
    database.exec("CREATE TABLE fixture (id INTEGER)");
    database.close();
    NodeFS.writeFileSync(
      unitPath,
      renderBootServiceUnit({
        program: ["/usr/bin/t3", "__service-launcher"],
        baseDir,
        logPath: NodePath.join(dir, "boot-service.log"),
        unitPath,
      }),
    );
    // Closing an SSH session sends SIGHUP; sending it from the stop step needs no timing.
    NodeFS.writeFileSync(
      NodePath.join(binDir, "systemctl"),
      `#!/bin/sh\necho "$2" >> "${calls}"\nif [ "$2" = stop ]; then kill -HUP "$PPID"; fi\n`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(NodePath.join(binDir, "busctl"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });

    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [binPath, "doctor", "--database", "--fix", "--base-dir", baseDir],
      { encoding: "utf8", env: { HOME: dir, PATH: `${binDir}:/usr/bin:/bin` } },
    );

    const steps = NodeFS.readFileSync(calls, "utf8").trim().split("\n");
    expect(steps, `${result.stdout}\n${result.stderr}`).toContain("stop");
    expect(steps.slice(steps.indexOf("stop"))).toContain("restart");
  });

  it("reports an unexpected failure on stderr, so --json stdout stays empty", () => {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [binPath, "thread", "list", "--json", "--base-dir", makeTempDir()],
      { encoding: "utf8", env: { ...process.env, T3CODE_PORT: "not-a-port" } },
    );

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("ConfigError");
  });

  // regression: #70680
  it("brackets an IPv6 address it cannot listen on", () => {
    // TCP cannot listen on a multicast address, even where the kernel allows binding foreign ones.
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [binPath, "serve", "--host", "ff0e::1", "--port", "47811", "--base-dir", makeTempDir()],
      // A server that does start would otherwise block this call for good.
      { encoding: "utf8", timeout: 60_000 },
    );

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("Could not start the server on [ff0e::1]:47811: ");
  });
});
