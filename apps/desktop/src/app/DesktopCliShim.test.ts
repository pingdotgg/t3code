// oxlint-disable effecttsgo/node-builtin-import -- Runs the rendered launcher in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import {
  type CliShimTarget,
  install,
  isManagedCliShim,
  LEGACY_MARKERS,
  MARKER,
  renderCliShim,
} from "./DesktopCliShim.ts";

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
  const shim = NodePath.join(root, "bin", "mn");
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

  // AppImageLauncher's binfmt-bypass runs the runtime as a child, and a caller that ignores HUP
  // leaves both ignoring it on top of the TERM the shim ignores.
  it.skipIf(!hasSetsid)("tears down the whole mounter session on exit", () => {
    const root = tempRoot();
    const image = NodePath.join(root, "image");
    // The CLI empties the mount, as the server's files leave it once the image is unmounted.
    writeExecutable(NodePath.join(image, "t3code"), '#!/bin/sh\nrm -f "$0"\nexit 3\n');
    const runtime = NodePath.join(root, "runtime");
    writeExecutable(
      runtime,
      [
        "#!/bin/sh",
        "trap '' HUP TERM",
        `echo $$ >'${root}/runtime.pid'`,
        `echo '${image}'`,
        "while :; do sleep 60; done",
        "",
      ].join("\n"),
    );
    const appImage = NodePath.join(root, "T3 Code.AppImage");
    writeExecutable(
      appImage,
      [
        "#!/bin/sh",
        '[ "$1" = --appimage-mount ] || exit 9',
        "trap '' HUP",
        `echo $$ >'${root}/wrapper.pid'`,
        `'${runtime}' &`,
        "wait",
        "",
      ].join("\n"),
    );
    const shim = writeShim(root, { kind: "appimage", appImage, executableName: "t3code" });
    const pids: Array<number> = [];
    try {
      expect(run(shim, ["--version"]).status).toBe(3);
      for (const name of ["wrapper.pid", "runtime.pid"]) {
        pids.push(Number(NodeFS.readFileSync(NodePath.join(root, name), "utf8")));
      }
      expect(pids.filter(isAlive)).toEqual([]);
      expect(NodeFS.existsSync(image)).toBe(false);
    } finally {
      for (const pid of pids) {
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
    const relative = NodeChildProcess.spawnSync("./bin/mn", [], { cwd: root, encoding: "utf8" });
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
      shimPath: "C:\\Users\\José\\.t3\\bin\\mn.cmd",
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
    expect(lines).toContain('set "T3CODE_CLI_PATH=C:\\Users\\José\\.t3\\bin\\mn.cmd"');
  });

  it("runs a standalone Bun AOT backend directly without ELECTRON_RUN_AS_NODE", () => {
    const root = tempRoot();
    const executable = NodePath.join(root, "Resources", "bun-server", "mncode-server");
    writeExecutable(executable, REPORTER);
    const shim = writeShim(root, { kind: "standalone", executable });
    const result = run(shim, ["--version"]);
    expect(result.status).toBe(3);
    expect(result.stdout.split("\n")).toEqual([
      `node= cli=${shim} home=${root}/home appimage=`,
      "--version",
      "",
    ]);
  });

  effectIt.effect("install prefers standalone Bun AOT binary on darwin unless opted out", () =>
    Effect.gen(function* () {
      const root = tempRoot();
      const home = NodePath.join(root, "home");
      const resourcesPath = NodePath.join(root, "Resources");
      const bunServer = NodePath.join(resourcesPath, "bun-server", "mncode-server");
      writeExecutable(bunServer, REPORTER);

      const layer = DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: home,
        platform: "darwin",
        processArch: "arm64",
        appVersion: "1.2.3",
        appPath: NodePath.join(resourcesPath, "app.asar"),
        isPackaged: true,
        resourcesPath,
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            DesktopConfig.layerTest({ T3CODE_HOME: home }),
          ),
        ),
      );

      const installedLayer = Layer.mergeAll(layer, NodeServices.layer);
      const installed = yield* install.pipe(
        Effect.provide(installedLayer),
        Effect.provideService(HostProcess.Environment, {}),
      );
      expect(Option.isSome(installed)).toBe(true);
      const shimPath = Option.getOrThrow(installed);
      expect(NodePath.basename(shimPath)).toBe("mn");
      const content = NodeFS.readFileSync(shimPath, "utf8");
      expect(content).toContain(`app='${bunServer}'`);
      expect(content).not.toContain("ELECTRON_RUN_AS_NODE=1");
      for (const aliasName of ["mncode", "t3"]) {
        const aliasPath = NodePath.join(NodePath.dirname(shimPath), aliasName);
        expect(NodeFS.existsSync(aliasPath)).toBe(true);
        expect(isManagedCliShim(NodeFS.readFileSync(aliasPath, "utf8"))).toBe(true);
      }

      const optOut = yield* install.pipe(
        Effect.provide(installedLayer),
        Effect.provideService(HostProcess.Environment, { MNCODE_DISABLE_BUN_AOT_BACKEND: "1" }),
      );
      expect(Option.isSome(optOut)).toBe(true);
      const optOutContent = NodeFS.readFileSync(shimPath, "utf8");
      expect(optOutContent).toContain("ELECTRON_RUN_AS_NODE=1");
      expect(optOutContent).toContain("apps/server/dist/bin.mjs");
      // The ASAR copy has no web client once the Bun AOT sidecar ships one.
      expect(optOutContent).toContain(
        `export T3CODE_STATIC_DIR='${NodePath.join(resourcesPath, "app.asar", "apps/server/dist/client")}'`,
      );
    }),
  );

  it("recognizes both current mncode and legacy T3 Code launcher markers", () => {
    expect(isManagedCliShim(`#!/bin/sh\n# ${MARKER}\n`)).toBe(true);
    for (const legacy of LEGACY_MARKERS) {
      expect(isManagedCliShim(`#!/bin/sh\n# ${legacy}\n`)).toBe(true);
    }
    expect(isManagedCliShim("#!/bin/sh\n# custom user launcher\n")).toBe(false);
  });
});
