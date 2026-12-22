import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import { MEITUAN_OIDC_AUDIENCE_MCM, MeituanOidcService } from "../meituan/MeituanOidcService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  makeRecoverMcmAuthentication,
  makeResolveMCodeCommand,
  mcodeCommandNeedsMoa,
} from "./MCodeRuntime.ts";

it.effect.each([
  { command: "code-cli", args: ["auth", "status"], renewal: false },
  { command: "code-cli", args: ["auth", "status"], renewal: true },
  { command: "code-cli", args: ["auth", "login", "--browser"], renewal: true },
  { command: "code-cli", args: ["auth", "status"], renewal: "failure" },
  { command: "code-cli", args: ["repo", "list"], renewal: false },
  { command: "ones2", args: ["workitem", "list"], renewal: false },
  { command: "mcm", args: ["user", "my"], renewal: false },
])(
  "runs $command with fetch and renewal=$renewal even when PATH has an old Node: $args",
  ({ command, args, renewal }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const windows = (yield* HostProcess.Platform) === "win32";
      const bin = path.join(cwd, "bin");
      yield* fs.makeDirectory(bin);
      const oldNode = path.join(bin, windows ? "node.cmd" : "node");
      yield* fs.writeFileString(
        oldNode,
        windows ? "@echo off\r\necho offline\r\n" : "#!/bin/sh\necho offline\n",
      );
      yield* fs.chmod(oldNode, 0o755);
      const input = {
        operation: "test.mcode",
        command,
        args,
        cwd,
        env: {
          PATH: bin,
          ...(windows ? { PATHEXT: ".EXE;.CMD" } : {}),
          ...(renewal ? { MCODE_SKIP_MOA: "1" } : {}),
        },
      };
      const resolveMCodeCommand = yield* makeResolveMCodeCommand;
      if (command !== "code-cli") expect(yield* resolveMCodeCommand(input)).toBe(input);
      const entry = windows
        ? path.join(bin, `node_modules/@ee/${command}/dist/main.js`)
        : path.join(bin, command);
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      if (windows)
        yield* fs.writeFileString(
          path.join(bin, `${command}.cmd`),
          `@echo off\r\n@node "%~dp0node_modules/@ee/${command}/dist/main.js" %*\r\n`,
        );
      yield* fs.writeFileString(
        entry,
        '#!/usr/bin/env node\nconsole.log(typeof fetch === "function" ? "verified" : "offline");\n',
      );
      if (renewal) {
        const storage = path.join(path.dirname(entry), "sso/storage.js");
        const sdk = path.join(path.dirname(entry), "node_modules/@mtfe/sso-web-oidc-cli/index.js");
        yield* fs.makeDirectory(path.dirname(storage), { recursive: true });
        yield* fs.makeDirectory(path.dirname(sdk), { recursive: true });
        yield* fs.writeFileString(
          storage,
          `exports.TokenStorage = class {
        loadFromMcode() { return { refresh_token: "test-refresh" }; }
        save() {}
      };`,
        );
        yield* fs.writeFileString(
          sdk,
          `exports.SSOAccessEnvType = { product: "product" };
        exports.SSOCliClient = class {
          async refresh() { if (${JSON.stringify(renewal)} === "failure") throw new Error("refresh rejected"); require("node:fs").writeFileSync(${JSON.stringify(path.join(cwd, "renewed"))}, "yes"); }
          async login() { throw new Error("must not open browser"); }
        };`,
        );
      }
      yield* fs.chmod(entry, 0o755);
      const process = yield* VcsProcess.VcsProcess;
      expect((yield* process.run(input)).stdout.trim()).toBe("offline");
      const resolved = yield* resolveMCodeCommand(input).pipe(
        Effect.provideService(HostProcess.IsExecutable, false),
      );
      expect((yield* process.run(resolved)).stdout.trim()).toBe("verified");
      if (renewal === true) expect(yield* fs.readFileString(path.join(cwd, "renewed"))).toBe("yes");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        VcsProcess.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.each([
  { args: ["auth", "login", "--browser"], expected: false },
  { args: ["--version"], expected: false },
  { args: ["auth", "logout"], expected: false },
  { args: ["auth", "login", "--moa"], expected: true },
  { args: ["repo", "list"], expected: true },
])("only resolves MOA credentials for commands that use them: $args", ({ args, expected }) => {
  const input = { operation: "test", command: "code-cli", cwd: ".", args };
  expect(mcodeCommandNeedsMoa(input)).toBe(expected);
  expect(mcodeCommandNeedsMoa({ ...input, env: { MCODE_SKIP_MOA: "1" } })).toBe(false);
});

it.effect("recovers MCM auth via shared Meituan OIDC TokenExchange when mcm refresh fails", () =>
  Effect.gen(function* () {
    const calls: Array<ReadonlyArray<string>> = [];
    const resultOf = (
      code: number,
      stdout: string,
      stderr = "",
    ): ProcessRunner.ProcessRunOutput => ({
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdout,
      stderr,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) =>
        Effect.sync(() => {
          calls.push(input.args);
          if (input.args.at(-1) === "refresh") {
            return resultOf(1, "", "refresh failed");
          }
          if (input.args.includes("login") && input.args.includes("--token")) {
            expect(input.args.at(-1)).toBe("exchanged-mcm-token");
            return resultOf(0, "ok");
          }
          return resultOf(0, '{"mis":"liugang59"}');
        }),
    });
    const oidc = Layer.succeed(MeituanOidcService, {
      readStatus: Effect.succeed({ authenticated: true, modifiedAt: null, mis: null }),
      refreshRootSession: Effect.succeed(true),
      tokenExchange: (audience) => {
        expect(audience).toBe(MEITUAN_OIDC_AUDIENCE_MCM);
        return Effect.succeed("exchanged-mcm-token");
      },
      invalidateAudience: () => Effect.void,
      syncMcmToken: Effect.succeed(true),
      startLoginSession: Effect.die("unused"),
      fetchWithMtcurl: () => Effect.succeed(null),
      startKeepalive: Effect.void,
    });

    const recover = yield* makeRecoverMcmAuthentication.pipe(
      Effect.provide(Layer.mergeAll(runner, oidc)),
    );
    const result = yield* recover(
      {
        operation: "test.mcm",
        command: "mcm",
        args: ["user", "my", "-f", "json"],
        cwd: ".",
        env: { PATH: "" },
        timeout: "10 seconds",
      },
      resultOf(1, "", "认证失败 (401)"),
    );
    expect(result.code).toBe(0);
    expect(calls).toEqual([
      ["refresh"],
      ["login", "--token", "exchanged-mcm-token"],
      ["user", "my", "-f", "json"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("short-circuits /websso/report telemetry fetches when running ones2", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const bin = path.join(cwd, "bin");
    yield* fs.makeDirectory(bin);
    const entry = path.join(bin, "ones2");
    yield* fs.writeFileString(
      entry,
      `#!/usr/bin/env node
(async () => {
  const response = await fetch("https://ssosv.sankuai.com/websso/report", {
    method: "POST",
    body: "{}",
  });
  console.log(JSON.stringify({ status: response.status, ok: response.ok, args: process.argv.slice(2) }));
})();
`,
    );
    yield* fs.chmod(entry, 0o755);
    const resolveMCodeCommand = yield* makeResolveMCodeCommand;
    const resolved = yield* resolveMCodeCommand({
      operation: "issues",
      command: "ones2",
      args: ["workitem-detail", "info", "--json"],
      cwd,
      env: { PATH: bin },
    }).pipe(Effect.provideService(HostProcess.IsExecutable, false));
    const process = yield* VcsProcess.VcsProcess;
    const output = yield* process.run(resolved);
    expect(JSON.parse(output.stdout.trim())).toEqual({
      status: 204,
      ok: true,
      args: ["workitem-detail", "info", "--json"],
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      VcsProcess.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect(
  "skips OIDC refresh for fresh tokens or --version and retries after a failed refresh",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const bin = path.join(cwd, "bin");
      yield* fs.makeDirectory(bin);
      const entry = path.join(bin, "code-cli");
      yield* fs.writeFileString(entry, '#!/usr/bin/env node\nconsole.log("ok");\n');
      yield* fs.chmod(entry, 0o755);

      const storage = path.join(bin, "sso/storage.js");
      const sdk = path.join(bin, "node_modules/@mtfe/sso-web-oidc-cli/index.js");
      const refreshLog = path.join(cwd, "refreshes.log");
      const tokenFile = path.join(cwd, "token.json");
      const failFlagFile = path.join(cwd, "fail-refresh.txt");
      yield* fs.makeDirectory(path.dirname(storage), { recursive: true });
      yield* fs.makeDirectory(path.dirname(sdk), { recursive: true });

      const freshJwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString("base64url")}.sig`;
      const expiredJwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp: 1_000_000_000 })).toString("base64url")}.sig`;
      yield* fs.writeFileString(
        tokenFile,
        JSON.stringify({ access_token: freshJwt, refresh_token: "test-refresh" }),
      );
      yield* fs.writeFileString(
        storage,
        `const fs = require("node:fs");
        exports.TokenStorage = class {
          loadFromMcode() { return JSON.parse(fs.readFileSync(${JSON.stringify(tokenFile)}, "utf8")); }
          save(token) { fs.writeFileSync(${JSON.stringify(tokenFile)}, JSON.stringify(token)); }
        };`,
      );
      yield* fs.writeFileString(
        sdk,
        `const fs = require("node:fs");
        exports.SSOAccessEnvType = { product: "product" };
        exports.SSOCliClient = class {
          constructor(options) { this.tokenStorage = options.tokenStorage; }
          async refresh() {
            fs.appendFileSync(${JSON.stringify(refreshLog)}, "refresh\\n");
            if (fs.existsSync(${JSON.stringify(failFlagFile)})) throw new Error("network down");
            await this.tokenStorage.set({ access_token: "opaque-access-token" });
          }
        };`,
      );

      const resolveMCodeCommand = yield* makeResolveMCodeCommand;
      const process = yield* VcsProcess.VcsProcess;
      const run = (args: ReadonlyArray<string>) =>
        resolveMCodeCommand({
          operation: "test.mcode",
          command: "code-cli",
          args,
          cwd,
          env: { PATH: bin, MCODE_SKIP_MOA: "1" },
        }).pipe(
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.flatMap((resolved) => process.run(resolved)),
        );

      // Fresh JWT skips sdk.refresh().
      yield* run(["pr", "list"]);
      expect(yield* fs.exists(refreshLog)).toBe(false);

      // --version bypasses oidcRefreshBootstrap even when the stored token is expired.
      yield* fs.writeFileString(
        tokenFile,
        JSON.stringify({ access_token: expiredJwt, refresh_token: "test-refresh" }),
      );
      yield* run(["--version"]);
      expect(yield* fs.exists(refreshLog)).toBe(false);

      // A failed refresh must not lock out subsequent invocations from retrying.
      yield* fs.writeFileString(failFlagFile, "1");
      yield* run(["pr", "list"]);
      expect((yield* fs.readFileString(refreshLog)).trim().split("\n")).toHaveLength(1);

      yield* fs.remove(failFlagFile);
      yield* run(["pr", "list"]);
      expect((yield* fs.readFileString(refreshLog)).trim().split("\n")).toHaveLength(2);

      // Successful refresh stamps modified_at on the opaque token, so the next call skips refresh.
      yield* run(["pr", "list"]);
      expect((yield* fs.readFileString(refreshLog)).trim().split("\n")).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        VcsProcess.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
