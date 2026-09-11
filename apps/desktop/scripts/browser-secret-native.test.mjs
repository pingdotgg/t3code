import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
// oxlint-disable-next-line t3code/no-global-process-runtime -- Native compilation only runs on the actual Linux host.
const hostPlatform = process.platform;
const hasLibsecret =
  hostPlatform === "linux" &&
  NodeChildProcess.spawnSync("pkg-config", ["--exists", "libsecret-1"]).status === 0;

describe.skipIf(hostPlatform !== "linux" || !hasLibsecret)("bundled libsecret helper", () => {
  let directory;
  let executable;
  beforeAll(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-browser-secret-test-"));
    executable = NodePath.join(directory, "t3-browser-secret");
    const root = NodeURL.fileURLToPath(new URL("../../../native/browser-secret/", import.meta.url));
    const flags = NodeChildProcess.execFileSync(
      "pkg-config",
      ["--cflags", "--libs", "libsecret-1"],
      {
        encoding: "utf8",
      },
    )
      .trim()
      .split(/\s+/);
    NodeChildProcess.execFileSync(
      process.env.CC || "cc",
      [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        NodePath.join(root, "main.c"),
        NodePath.join(root, "test.c"),
        "-Wl,--wrap=secret_service_search_sync",
        "-Wl,--wrap=secret_item_get_locked",
        "-Wl,--wrap=secret_item_get_secret",
        "-o",
        executable,
        ...flags,
      ],
      { stdio: "pipe" },
    );
  });
  afterAll(() => {
    if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  const run = (args) =>
    NodeChildProcess.spawnSync(executable, args, {
      env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/unused-test-bus" },
    });

  it("preserves the exact secret bytes with no added or removed delimiter", () => {
    const result = run(["success"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual(Buffer.from("secret\0with whitespace \t\r\n"));
    expect(result.stderr.length).toBe(0);
  });

  it.each([
    ["missing", 2],
    ["locked", 3],
    ["cancelled", 3],
    ["unavailable", 4],
  ])("reports %s without emitting a secret", (scenario, code) => {
    const result = run([scenario]);
    expect(result.status).toBe(code);
    expect(result.stdout.length).toBe(0);
  });
});
