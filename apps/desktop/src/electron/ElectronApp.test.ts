// oxlint-disable effecttsgo/node-builtin-import -- Watches for the file a relaunched process writes, without polling.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { beforeEach, vi } from "vite-plus/test";

const { getSystemLocaleMock, getUserDefaultMock } = vi.hoisted(() => ({
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
}));

vi.mock("electron", () => ({
  app: {
    getSystemLocale: getSystemLocaleMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("relaunchOnLinux", () => {
  it.live.each([{ helper: "prompt" }, { helper: "late" }])(
    "starts the outer AppImage with its arguments once the old process is gone ($helper helper)",
    ({ helper }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-linux-relaunch-" });
        const appImage = path.join(dir, "T3 Code (Beta).AppImage");
        const report = path.join(dir, "report");
        yield* fileSystem.writeFileString(
          appImage,
          `#!/bin/bash
state=gone
IFS= read -r stat < "/proc/$OLD_PID/stat" && [[ \${stat##*) } != Z* ]] && state=running
printf '%s\\n' "$state" "$@" > '${report}.tmp'
mv '${report}.tmp' '${report}'
`,
        );
        yield* fileSystem.chmod(appImage, 0o755);

        const bin = path.join(dir, "bin");
        yield* fileSystem.makeDirectory(bin);
        const oldProcessGone = path.join(dir, "old-process-gone");
        NodeChildProcess.execFileSync("mkfifo", [oldProcessGone]);
        // Opened for reading too, so neither the open nor the write waits for the late helper.
        const gate = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.openSync(oldProcessGone, "r+")),
          (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
        );
        if (helper === "late") {
          const bash = path.join(bin, "bash");
          yield* fileSystem.writeFileString(
            bash,
            `#!/bin/bash\nread -r < '${oldProcessGone}'\nexec /bin/bash "$@"\n`,
          );
          yield* fileSystem.chmod(bash, 0o755);
        }

        const relaunched = yield* Deferred.make<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(dir, (_event, name) => {
              if (name === "report") Deferred.doneUnsafe(relaunched, Effect.void);
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        );

        const mount = path.join(dir, "mount");
        yield* fileSystem.makeDirectory(mount);
        const relaunch = `
        import { relaunchOnLinux } from ${JSON.stringify(new URL("./linuxRelaunch.ts", import.meta.url).href)};
        process.env.OLD_PID = String(process.pid);
        process.env.PATH = ${JSON.stringify(bin)} + ":" + process.env.PATH;
        relaunchOnLinux(${JSON.stringify(path.join(mount, "t3code"))}, ["--flag", "arg with spaces"]);
        process.exit(0);
      `;
        yield* Effect.sync(() =>
          NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", relaunch], {
            env: {
              ...process.env,
              APPIMAGE: appImage,
              APPDIR: mount,
            },
            stdio: "ignore",
          }).once("exit", () => NodeFS.writeSync(gate, "\n")),
        );
        yield* Deferred.await(relaunched);

        assert.strictEqual(
          yield* fileSystem.readFileString(report),
          "gone\n--flag\narg with spaces\n",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
