// oxlint-disable effecttsgo/node-builtin-import -- Runs the rendered launcher in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { type CliShimTarget, install, renderCliShim } from "./DesktopCliShim.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const tempRoot = (parent = NodeOS.tmpdir()) => {
  const root = NodeFS.mkdtempSync(NodePath.join(parent, "t3-cli-shim-"));
  directories.push(root);
  return root;
};

const writeExecutable = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode: 0o755 });
};

const writeShim = (root: string, target: CliShimTarget) => {
  const shim = NodePath.join(root, "bin", "t3");
  writeExecutable(
    shim,
    renderCliShim({ target, shimPath: shim, t3Home: NodePath.join(root, "home") }),
  );
  return shim;
};

const run = (
  shim: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = {},
  cwd?: string,
) =>
  NodeChildProcess.spawnSync(shim, args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });

const REPORTER =
  '#!/bin/sh\necho "node=$ELECTRON_RUN_AS_NODE cli=$T3CODE_CLI_PATH home=$T3CODE_HOME appimage=$APPIMAGE"\nprintf "%s\\n" "$@"\nexit 3\n';

const fakeAppImage = (canMount = true, app = REPORTER, executableName = "t3code") => {
  const root = tempRoot();
  const image = NodePath.join(root, "image");
  writeExecutable(NodePath.join(image, executableName), app);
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
  const shim = writeShim(root, { kind: "appimage", appImage, executableName });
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

  it.live.each(["absolute", "relative"])(
    "keeps fallback extraction in the installed scratch directory with a %s home",
    (kind) =>
      Effect.gen(function* () {
        const { root, appImage } = fakeAppImage(
          false,
          REPORTER,
          NodePath.basename(process.execPath),
        );
        const home = NodePath.join(tempRoot(process.cwd()), "home");
        const configuredHome = kind === "relative" ? NodePath.relative(process.cwd(), home) : home;
        const environment = DesktopEnvironment.layer({
          dirname: root,
          homeDirectory: root,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.1.0",
          appPath: root,
          isPackaged: true,
          resourcesPath: root,
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              NodeServices.layer,
              DesktopConfig.layerTest({ T3CODE_HOME: configuredHome, APPIMAGE: appImage }),
            ),
          ),
        );
        const installed = yield* install.pipe(Effect.provide(environment));
        const shim = NodePath.join(home, "bin", "t3");
        const callerTemp = NodePath.join(root, "caller-tmp");
        const scratch = NodePath.join(home, "scratch", "tmp");
        NodeFS.mkdirSync(callerTemp);

        const result = run(shim, ["--version"], { TMPDIR: callerTemp }, root);

        expect(result.status).toBe(3);
        expect(result.stdout).toContain(`cli=${shim} home=${home} `);
        expect(result.stdout).toContain(NodeFS.realpathSync(scratch) + NodePath.sep);
        expect(result.stdout).toContain(
          "squashfs-root/resources/app.asar/apps/server/dist/bin.mjs",
        );
        expect(NodeFS.readdirSync(callerTemp)).toEqual([]);
        expect(NodeFS.readdirSync(scratch)).toEqual([]);
        expect(Option.getOrNull(installed)).toBe(shim);
      }),
  );

  it("runs fallback extraction when the scratch directory cannot be locked", () => {
    const { root, shim } = fakeAppImage(false);
    const tools = NodePath.join(root, "tools");
    writeExecutable(NodePath.join(tools, "flock"), "#!/bin/sh\nexit 1\n");

    const result = run(shim, ["--version"], { PATH: `${tools}:${process.env.PATH ?? ""}` });

    expect(result.status).toBe(3);
    expect(result.stdout).toContain("squashfs-root/resources/app.asar/apps/server/dist/bin.mjs");
  });

  it("keeps extraction out of the install's scratch when the caller does not own the shim", () => {
    const { root, shim } = fakeAppImage(false);
    const tools = NodePath.join(root, "tools");
    const uid = process.getuid?.() === 0 ? 1000 : 0;
    writeExecutable(NodePath.join(tools, "id"), `#!/bin/sh\necho ${uid}\n`);

    const result = run(shim, ["--version"], { PATH: `${tools}:${process.env.PATH ?? ""}` });

    expect(result.status).toBe(3);
    expect(result.stdout).toContain(NodeFS.realpathSync("/var/tmp") + "/t3-cli-appimage.");
    expect(NodeFS.existsSync(NodePath.join(root, "home", "scratch"))).toBe(false);
  });

  it("preserves an inherited bootstrap descriptor during fallback extraction", () => {
    const { root, shim } = fakeAppImage(false, "#!/bin/sh\ncat <&8\n");
    const bootstrap = NodePath.join(root, "bootstrap");
    NodeFS.writeFileSync(bootstrap, "fixture\n");
    const fd = NodeFS.openSync(bootstrap, "r");
    try {
      const result = NodeChildProcess.spawnSync(shim, ["--bootstrap-fd", "8"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH },
        stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", "ignore", fd],
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("fixture\n");
    } finally {
      NodeFS.closeSync(fd);
    }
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
