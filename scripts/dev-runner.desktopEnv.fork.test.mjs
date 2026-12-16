import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeDevelopmentEnvironmentScript } from "../apps/desktop/scripts/electron-launcher.mjs";
import { ENV_PREFIX } from "../fork/ids.ts";
import { rebrand } from "../fork/rebrand.ts";
import { createDevRunnerEnv } from "./dev-runner.ts";

// The fork's build rebrands the desktop's main process to read INVAPP_* (fork/rebrand.ts), and `vp run dev:desktop`
// runs that build; the dev runner speaks T3CODE_*, and the desktop's dev launcher passes both.

// Runs the real launcher with inert imports, as upstream's electron-launcher.test.mjs does, and returns the
// environment it hands Electron.
const launchEnvFor = async (env) => {
  const source = NodeFS.readFileSync(
    new URL("../apps/desktop/scripts/dev-electron.mjs", import.meta.url),
    "utf8",
  );
  let launched;
  const inertTimer = () => ({ unref: () => undefined, ref: () => undefined });
  await NodeVM.runInNewContext(
    `(async () => { ${source.replace(/^import\s[\s\S]*?;\n/gm, "")} })()`,
    {
      NodeChildProcess: {
        execFileSync: () => undefined,
        spawnSync: () => undefined,
        spawn: (_command, _args, options) => {
          launched ??= options.env;
          return new NodeEvents.EventEmitter();
        },
      },
      NodeFS: { watch: () => ({ close: () => undefined }) },
      NodeOS: { platform: () => "linux" },
      NodePath,
      DevAppCleanup: {
        findDevApps: () => undefined,
        terminateDevApps: () => undefined,
        runDevAppCleanup: async () => [],
      },
      desktopDir: "/repo/apps/desktop",
      resolveDevProtocolClient: () => null,
      resolveElectronLaunchCommand: (args) => ({ electronPath: "electron", args }),
      waitForResources: async () => undefined,
      URL,
      setTimeout: inertTimer,
      setInterval: inertTimer,
      clearTimeout: () => undefined,
      clearInterval: () => undefined,
      process: { env, execPath: "node", ppid: 1, once: () => undefined },
    },
  );
  assert.isDefined(launched, "the launcher spawned Electron");
  return launched;
};

// Every T3CODE_* name the desktop's main process reads, as its source spells them.
const desktopReads = () => {
  const names = new Set();
  const walk = (dir) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        for (const match of NodeFS.readFileSync(path, "utf8").matchAll(/"(T3CODE_[A-Z0-9_]+)"/g)) {
          names.add(match[1]);
        }
      }
    }
  };
  walk(NodePath.join(import.meta.dirname, "../apps/desktop/src"));
  return [...names].toSorted();
};

it.layer(NodeServices.layer)("dev:desktop's environment (fork)", (it) => {
  describe("the desktop dev launcher", () => {
    it.effect(
      "hands Electron every name it reads, as the rebranded main process spells it, and no stale home",
      () =>
        Effect.gen(function* () {
          const runnerEnv = yield* createDevRunnerEnv({
            mode: "dev:desktop",
            baseEnv: { PATH: "/usr/bin", [`${ENV_PREFIX}HOME`]: "/Users/someone/.invincible-app" },
            serverOffset: 31,
            webOffset: 31,
            t3Home: "/tmp/scratch-home",
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });
          const launchEnv = yield* Effect.promise(() =>
            launchEnvFor({ ...runnerEnv, VITE_DEV_SERVER_URL: "http://localhost:5733" }),
          );
          const read = desktopReads();
          assert.isTrue(read.includes("T3CODE_PORT") && read.includes("T3CODE_HOME"));
          for (const upstreamName of read) {
            const value = runnerEnv[upstreamName];
            if (value === undefined) continue;
            const rebrandedName = JSON.parse(rebrand(`"${upstreamName}"`));
            assert.equal(launchEnv[rebrandedName], value, `${rebrandedName} for ${upstreamName}`);
          }
          assert.equal(launchEnv[`${ENV_PREFIX}PORT`], runnerEnv.T3CODE_PORT);
          assert.equal(launchEnv[`${ENV_PREFIX}HOME`], "/tmp/scratch-home");
        }),
    );
  });

  // A link opens the dev bundle without the dev runner; its launcher script sources this file instead.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The file is a POSIX shell script; native Windows has no /bin/sh.
  it.skipIf(NodeOS.platform() === "win32")(
    "gives a link-opened dev desktop the rebranded names from its fallback environment file, and no stale home",
    () => {
      const script = makeDevelopmentEnvironmentScript({
        VITE_DEV_SERVER_URL: "http://localhost:5764",
        T3CODE_PORT: "17511",
        T3CODE_HOME: "/tmp/scratch-home",
      });
      const sourced = NodeChildProcess.execFileSync("/bin/sh", ["-c", `${script}\nenv`], {
        env: { PATH: "/usr/bin:/bin", [`${ENV_PREFIX}HOME`]: "/Users/someone/.invincible-app" },
        encoding: "utf8",
      });
      const env = Object.fromEntries(
        sourced.split("\n").flatMap((line) => {
          const at = line.indexOf("=");
          return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
        }),
      );
      for (const upstreamName of desktopReads()) {
        if (env[upstreamName] === undefined) continue;
        const rebrandedName = JSON.parse(rebrand(`"${upstreamName}"`));
        assert.equal(env[rebrandedName], env[upstreamName], `${rebrandedName} for ${upstreamName}`);
      }
      assert.equal(env[`${ENV_PREFIX}PORT`], "17511");
      assert.equal(env[`${ENV_PREFIX}HOME`], "/tmp/scratch-home");
    },
  );

  // A runner told not to export traces says so to a dev desktop a link opens later, as it does to the one it launches.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The file is a POSIX shell script; native Windows has no /bin/sh.
  it.skipIf(NodeOS.platform() === "win32")(
    "keeps trace export off for a link-opened dev desktop when the runner turned it off",
    () => {
      const script = makeDevelopmentEnvironmentScript({
        VITE_DEV_SERVER_URL: "http://localhost:5764",
        T3CODE_PORT: "17511",
        T3CODE_OTLP_TRACES_URL: "http://127.0.0.1:4318/v1/traces",
        T3CODE_OTEL_SDK_DISABLED: "true",
        OTEL_SDK_DISABLED: "true",
      });
      const sourced = NodeChildProcess.execFileSync("/bin/sh", ["-c", `${script}\nenv`], {
        env: { PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      const lines = new Set(sourced.split("\n"));
      for (const name of [
        "T3CODE_OTEL_SDK_DISABLED",
        `${ENV_PREFIX}OTEL_SDK_DISABLED`,
        "OTEL_SDK_DISABLED",
      ]) {
        assert.isTrue(lines.has(`${name}=true`), `${name}=true`);
      }
    },
  );
});
