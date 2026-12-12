// oxlint-disable effecttsgo/node-builtin-import -- These tests exercise real sockets and the CLI subprocess.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, it } from "@effect/vitest";

import { keepsRunningServer } from "./sshHelper.ts";
import { probe } from "./sshProbe.ts";

const cliPath = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
// Reports on stderr when bin.ts falls through to the full CLI.
const preload = `import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.endsWith("/binMain.ts")) process.stderr.write("CLI_LOADED\\n");
    return result;
  },
});`;

const listen = (server: NodeNet.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port)),
  );
const close = (server: NodeNet.Server) => new Promise((resolve) => server.close(resolve));

const runHelper = (args: ReadonlyArray<string>) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    NodeChildProcess.execFile(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        cliPath,
        "__ssh-helper",
        ...args,
      ],
      (error, stdout, stderr) =>
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout,
          stderr,
        }),
    );
  });

const runtime = (fields: Record<string, unknown>) =>
  JSON.stringify({ version: 1, pid: 42, port: 3773, ...fields });

it("keeps a same-or-newer server and replaces an older or unidentified one", () => {
  assert.isTrue(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 42, "0.1.6"));
  assert.isTrue(
    keepsRunningServer(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.6"),
  );
  assert.isFalse(
    keepsRunningServer(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.7"),
  );
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.5" }), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 7, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({}), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "latest" }), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer("", 42, "0.1.6"));
});

it("treats a response cut off mid-body as not ready", async () => {
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(200);
    response.write("partial", () => response.socket?.destroy());
  });
  const port = await listen(server);
  try {
    assert.strictEqual(await probe(port, 500), "not-ready");
  } finally {
    await close(server);
  }
});

it("answers the launch script's probes without loading the CLI", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-probe-"));
  const ready = NodeHttp.createServer((_request, response) => response.end());
  const refused = NodeNet.createServer();
  try {
    const readyPort = await listen(ready);
    const refusedPort = await listen(refused);
    await close(refused);
    const runtimeFile = NodePath.join(dir, "runtime.json");
    await NodeFSP.writeFile(
      runtimeFile,
      JSON.stringify({ pid: process.pid, port: readyPort, origin: "http://127.0.0.1" }),
    );

    const runtime = await runHelper(["runtime-port", runtimeFile]);
    assert.deepStrictEqual(runtime, {
      code: 0,
      stdout: `${process.pid} ${readyPort} 127.0.0.1`,
      stderr: "",
    });
    assert.deepStrictEqual(await runHelper(["runtime-port", NodePath.join(dir, "absent.json")]), {
      code: 1,
      stdout: "",
      stderr: "",
    });
    assert.deepStrictEqual(
      await runHelper(["wait-ready", String(readyPort), "5000", "1000", "127.0.0.1"]),
      {
        code: 0,
        stdout: "",
        stderr: "",
      },
    );
    assert.deepStrictEqual(await runHelper(["wait-ready", String(refusedPort), "200", "100"]), {
      code: 2,
      stdout: "",
      stderr: "",
    });
    const picked = await runHelper([
      "pick-port",
      NodePath.join(dir, "port"),
      String(refusedPort),
      // A window past 65535 is left to the CLI, which would load it.
      String(Math.min(5, 65_536 - refusedPort)),
    ]);
    assert.strictEqual(picked.code, 0);
    assert.match(picked.stdout, /^\d+$/);
    assert.strictEqual(picked.stderr, "");

    const help = await runHelper(["wait-ready", "--help"]);
    assert.strictEqual(help.code, 0);
    assert.include(help.stdout, "t3 __ssh-helper wait-ready");
    assert.include(help.stderr, "CLI_LOADED");
  } finally {
    ready.closeAllConnections();
    await close(ready);
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
