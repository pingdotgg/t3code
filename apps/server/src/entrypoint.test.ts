// @effect-diagnostics nodeBuiltinImport:off - entrypoint detection is a Node filesystem boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";

import { renderBootServiceUnit } from "./cloud/bootService.ts";
import { isEntrypoint } from "./entrypoint.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const binPath = NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url));
const isLinux = HostProcess.Platform.defaultValue() === "linux";

const makeTempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-entrypoint-test-"));

describe("isEntrypoint", () => {
  it("matches the entrypoint path when the runtime has no import.meta.main", () => {
    // Node 22.16, 22.17 and 23.11 are inside `engines.node` but leave it undefined.
    const dir = makeTempDir();
    const entry = NodePath.join(dir, "bin.mjs");
    NodeFS.writeFileSync(entry, "");

    expect(
      isEntrypoint({
        moduleUrl: NodeURL.pathToFileURL(entry).href,
        entryPath: entry,
        runtimeMain: undefined,
      }),
    ).toBe(true);
  });

  it.skipIf(!symlinksSupported)(
    "matches through a symlinked entrypoint, as npm and npx install it",
    () => {
      const dir = makeTempDir();
      const real = NodePath.join(dir, "bin.mjs");
      const link = NodePath.join(dir, "t3");
      NodeFS.writeFileSync(real, "");
      NodeFS.symlinkSync(real, link);

      // macOS temp directories can be symlinks; Node resolves module URLs to real paths.
      expect(
        isEntrypoint({
          moduleUrl: NodeURL.pathToFileURL(NodeFS.realpathSync(real)).href,
          entryPath: link,
          runtimeMain: undefined,
        }),
      ).toBe(true);
    },
  );

  it("stays false for an imported module that is not the entrypoint", () => {
    const dir = makeTempDir();
    const entry = NodePath.join(dir, "bin.mjs");
    const imported = NodePath.join(dir, "cli.mjs");
    NodeFS.writeFileSync(entry, "");
    NodeFS.writeFileSync(imported, "");

    expect(
      isEntrypoint({
        moduleUrl: NodeURL.pathToFileURL(imported).href,
        entryPath: entry,
        runtimeMain: undefined,
      }),
    ).toBe(false);
  });

  it.skipIf(!isLinux)(
    "sets /proc/<pid>/comm to agentvela without overwriting /proc/<pid>/cmdline",
    () => {
      const dir = makeTempDir();
      try {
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
        expect(proc.comm).toBe("agentvela");
        expect(proc.cmdline.slice(-cliArgs.length - 1)).toEqual([binPath, ...cliArgs]);
        expect(proc.cmdline.join(" ")).toMatch(/ serve --host 127\.0\.0\.1 --port \d+/);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("t3 CLI", () => {
  it.skipIf(!isLinux)("doctor restarts the service when its terminal hangs up", () => {
    const dir = makeTempDir();
    try {
      const baseDir = NodePath.join(dir, "t3-home");
      const stateDir = NodePath.join(baseDir, "userdata");
      const binDir = NodePath.join(dir, "bin");
      const unitPath = NodePath.join(dir, ".config", "systemd", "user", "agentvela.service");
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
          program: ["/usr/bin/agentvela", "__service-launcher"],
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
        [binPath, "doctor", "--fix", "--base-dir", baseDir],
        { encoding: "utf8", env: { HOME: dir, PATH: `${binDir}:/usr/bin:/bin` } },
      );

      const steps = NodeFS.readFileSync(calls, "utf8").trim().split("\n");
      expect(steps, `${result.stdout}\n${result.stderr}`).toContain("stop");
      expect(steps.slice(steps.indexOf("stop"))).toContain("restart");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an unexpected failure on stderr, so --json stdout stays empty", () => {
    const dir = makeTempDir();
    try {
      const baseDir = NodePath.join(dir, "not-a-directory");
      NodeFS.writeFileSync(baseDir, "");

      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [binPath, "thread", "list", "--json", "--base-dir", baseDir],
        { encoding: "utf8" },
      );

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("ERROR");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
