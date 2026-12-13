// oxlint-disable effecttsgo/node-builtin-import -- entrypoint detection is a Node filesystem boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";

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

  it.skipIf(!isLinux)("sets /proc/<pid>/comm to t3 without overwriting /proc/<pid>/cmdline", () => {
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
      expect(proc.comm).toBe("t3");
      expect(proc.cmdline.slice(-cliArgs.length - 1)).toEqual([binPath, ...cliArgs]);
      expect(proc.cmdline.join(" ")).toMatch(/ serve --host 127\.0\.0\.1 --port \d+/);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("t3 CLI", () => {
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
