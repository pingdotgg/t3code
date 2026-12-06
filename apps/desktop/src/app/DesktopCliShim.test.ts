// @effect-diagnostics nodeBuiltinImport:off - Runs the rendered launcher in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { type CliShimTarget, renderCliShim } from "./DesktopCliShim.ts";

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const tempRoot = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-shim-"));
  directories.push(root);
  return root;
};

const writeExecutable = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode: 0o755 });
};

const writeShim = (root: string, target: CliShimTarget) => {
  const shim = NodePath.join(root, "bin", "t3");
  writeExecutable(shim, renderCliShim({ target, shimPath: shim, t3Home: `${root}/home` }));
  return shim;
};

const run = (shim: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.spawnSync(shim, args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });

const REPORTER =
  '#!/bin/sh\necho "node=$ELECTRON_RUN_AS_NODE cli=$T3CODE_CLI_PATH home=$T3CODE_HOME appimage=$APPIMAGE"\nprintf "%s\\n" "$@"\nexit 3\n';

const fakeAppImage = (canMount = true, app = REPORTER) => {
  const root = tempRoot();
  const image = NodePath.join(root, "image");
  writeExecutable(NodePath.join(image, "t3code"), app);
  const appImage = NodePath.join(root, "T3 Code.AppImage");
  writeExecutable(
    appImage,
    [
      "#!/bin/sh",
      `if [ "$1" = --appimage-extract ]; then cp -R '${image}' squashfs-root; exit 0; fi`,
      '[ "$1" = --appimage-mount ] || exit 9',
      '[ -n "$APPIMAGE_EXTRACT_AND_RUN" ] && exit 8',
      // Like the FUSE runtime, any of these unmounts. fd 3 reports to the test when it is open.
      // Trapped before the mount is announced, or the test's probe can arrive first and be lost.
      "trap 'echo unmounted >&3 2>/dev/null; exit 0' TERM HUP INT",
      "trap 'echo mounted >&3 2>/dev/null' WINCH",
      `echo $$ >'${root}/mounter.pid'`,
      canMount ? `echo '${image}'` : 'echo "Cannot mount AppImage"; exit 1',
      "while :; do sleep 0.05; done",
      "",
    ].join("\n"),
  );
  const shim = writeShim(root, { kind: "appimage", appImage, executableName: "t3code" });
  return { root, image, appImage, shim };
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const hasSetsid = NodeChildProcess.spawnSync("setsid", ["true"]).status === 0;

describe("renderCliShim", () => {
  // The server skips its compile cache only under APPIMAGE; each mount path is new.
  it("tells the CLI it runs from the mounted AppImage", () => {
    const { appImage, shim } = fakeAppImage();
    const result = run(shim, ["--version"]);
    expect(result.status).toBe(3);
    expect(result.stdout).toContain(`appimage=${appImage}`);
    const closedStdin = NodeChildProcess.spawnSync("sh", ["-c", '"$0" --version <&-', shim]);
    expect(closedStdin.status).toBe(3);
  });

  // Wrappers like AppImageLauncher's binfmt-bypass fork the AppImage runtime as a child inside
  // the mounter session, and callers with SIGHUP ignored (daemons, nohup, desktop subprocesses)
  // prevent SIGHUP from terminating the runtime (which already inherits SIGTERM=SIG_IGN).
  it.each([
    {
      name: "child process in the mounter session when wrapper exits on SIGHUP",
      wrapperScript: (root: string, runtime: string) =>
        [
          "#!/bin/sh",
          '[ "$1" = --appimage-mount ] || exit 9',
          `exec '${process.execPath}' -e 'const fs = require("node:fs"), cp = require("node:child_process"); fs.writeFileSync(process.argv[1], String(process.pid)); const c = cp.spawn(process.argv[2], [], { stdio: "inherit" }); process.on("SIGHUP", () => process.exit(0)); c.on("exit", () => process.exit(0));' '${root}/wrapper.pid' '${runtime}'`,
          "",
        ].join("\n"),
      runtimeScript: (root: string, image: string) =>
        [
          "#!/bin/sh",
          `exec '${process.execPath}' -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], String(process.pid)); process.on("SIGHUP", () => process.exit(0)); console.log(process.argv[2]); setInterval(() => {}, 1000);' '${root}/runtime.pid' '${image}'`,
          "",
        ].join("\n"),
    },
    {
      name: "binfmt-bypass-style wrapper and child ignoring SIGHUP and SIGTERM",
      wrapperScript: (root: string, runtime: string) =>
        [
          "#!/bin/sh",
          '[ "$1" = --appimage-mount ] || exit 9',
          `echo $$ >'${root}/wrapper.pid'`,
          `'${runtime}' &`,
          "child=$!",
          `trap 'kill -HUP "$child" 2>/dev/null' HUP`,
          'while kill -0 "$child" 2>/dev/null; do wait "$child" 2>/dev/null; done',
          "",
        ].join("\n"),
      runtimeScript: (root: string, image: string) =>
        [
          "#!/bin/sh",
          "trap '' HUP TERM",
          `echo $$ >'${root}/runtime.pid'`,
          `echo '${image}'`,
          "while :; do sleep 60; done",
          "",
        ].join("\n"),
    },
  ])("tears down $name on exit", ({ wrapperScript, runtimeScript }) => {
    if (!hasSetsid) return;
    const root = tempRoot();
    const image = NodePath.join(root, "image");
    writeExecutable(NodePath.join(image, "t3code"), REPORTER);
    const runtime = NodePath.join(root, "runtime");
    writeExecutable(runtime, runtimeScript(root, image));
    const appImage = NodePath.join(root, "T3 Code.AppImage");
    writeExecutable(appImage, wrapperScript(root, runtime));
    const shim = writeShim(root, { kind: "appimage", appImage, executableName: "t3code" });
    let wrapperPid: number | undefined;
    let runtimePid: number | undefined;
    try {
      const result = run(shim, ["--version"]);
      expect(result.status).toBe(3);
      wrapperPid = Number(NodeFS.readFileSync(NodePath.join(root, "wrapper.pid"), "utf8").trim());
      runtimePid = Number(NodeFS.readFileSync(NodePath.join(root, "runtime.pid"), "utf8").trim());
      expect(isAlive(wrapperPid)).toBe(false);
      expect(isAlive(runtimePid)).toBe(false);
    } finally {
      for (const pid of [wrapperPid ? -wrapperPid : undefined, wrapperPid, runtimePid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  });

  it("keeps the install's T3 home under sudo, unless one is set", () => {
    const root = tempRoot();
    writeExecutable(NodePath.join(root, "app"), REPORTER);
    const shim = writeShim(root, {
      kind: "direct",
      executable: NodePath.join(root, "app"),
      entry: "/bin.mjs",
    });
    expect(run(shim, []).stdout).toContain(`home=${root}/home`);
    expect(run(shim, [], { T3CODE_HOME: "/elsewhere" }).stdout).toContain("home=/elsewhere");
    const relative = NodeChildProcess.spawnSync("./bin/t3", [], { cwd: root, encoding: "utf8" });
    expect(relative.stdout).toContain(`cli=${shim}`);
  });

  it("runs an installed app's server directly", () => {
    const root = tempRoot();
    const executable = NodePath.join(root, "opt", "T3 Code", "t3code");
    writeExecutable(executable, REPORTER);
    const shim = writeShim(root, {
      kind: "direct",
      executable,
      entry: "/opt/T3's/app.asar/bin.mjs",
    });
    expect(run(shim, ["browser", "setup"]).stdout.split("\n").slice(1)).toEqual([
      "/opt/T3's/app.asar/bin.mjs",
      "browser",
      "setup",
      "",
    ]);
  });

  it("writes a Windows launcher that keeps cmd from reinterpreting paths", () => {
    const executable = "C:\\Apps\\R&whoami&X 100%\\!CHANNEL!\\T3 Code.exe";
    const script = renderCliShim({
      target: { kind: "windows", executable, entry: "C:\\Apps\\server.asar\\bin.mjs" },
      shimPath: "C:\\Users\\José\\.t3\\bin\\t3.cmd",
      t3Home: "C:\\Users\\José\\.t3",
    });
    const lines = script.split("\r\n");
    expect(lines).toContain("setlocal EnableExtensions DisableDelayedExpansion");
    expect(lines).toContain("chcp 65001 >nul");
    expect(lines).toContain(
      'if exist "C:\\Apps\\R&whoami&X 100%%\\!CHANNEL!\\T3 Code.exe" goto run',
    );
    const bare = lines.filter(
      (line) => line.includes("whoami") && !/"[^"]*whoami[^"]*"/.test(line),
    );
    expect(bare).toEqual([]);
    expect(lines).toContain('set "T3CODE_CLI_PATH=C:\\Users\\José\\.t3\\bin\\t3.cmd"');
  });
});
