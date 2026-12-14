import { VcsProcessSpawnError, isRequirementCli } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import { resolveCommandPath, resolveCommandPaths } from "@t3tools/shared/shell";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MEITUAN_OIDC_AUDIENCE_MCM, MeituanOidcService } from "../meituan/MeituanOidcService.ts";
import { makeSkillInstallerNode } from "../skills/skillInstallerNode.ts";
import * as ProcessRunner from "../processRunner.ts";

// Keep refresh inside the installed CLI runtime so its SDK and encrypted token store stay aligned.
const oidcRefreshBootstrap = `
const { createRequire } = require("node:module");
const path = require("node:path");
const cli = process.argv[1];
const cliRequire = createRequire(cli);
(async () => {
  try {
    const { TokenStorage } = cliRequire(path.join(path.dirname(cli), "sso/storage.js"));
    const storage = new TokenStorage("f32a546874");
    let saved = storage.loadFromMcode();
    if (saved?.refresh_token) {
      const { SSOCliClient, SSOAccessEnvType } = cliRequire("@mtfe/sso-web-oidc-cli");
      const sdk = new SSOCliClient({
        clientId: "f32a546874",
        accessEnv: SSOAccessEnvType.product,
        tokenStorage: {
          get: async () => saved,
          set: async (token) => { saved = { ...saved, ...token }; storage.save(saved); },
        },
      });
      await sdk.refresh();
    }
  } catch {}
  process.argv = [process.execPath, cli, ...process.argv.slice(2)];
  await import(require("node:url").pathToFileURL(cli).href);
})().catch(() => { process.exitCode = 1; });
`;

export function mcodeCommandNeedsMoa(input: SourceControlProcessInput) {
  return (
    input.env?.MCODE_SKIP_MOA !== "1" &&
    !input.args.includes("--browser") &&
    input.args[0] !== "--version" &&
    !(input.args[0] === "auth" && input.args[1] === "logout")
  );
}

export const makeResolveMCodeCommand = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const resolveCliNode = yield* makeSkillInstallerNode;
  return Effect.fn("MCodeRuntime.resolve", { attributes: routineSpan })(
    function* (input: SourceControlProcessInput) {
      if (input.command !== "code-cli" && !isRequirementCli(input.command)) return input;
      const env = { ...environment, ...input.env };
      if (isRequirementCli(input.command)) {
        const [executable] = yield* resolveCommandPaths(input.command, { env, until: () => true });
        if (!executable) return input;
        const invocation = yield* resolveCliNode(executable, input.args, env);
        return invocation
          ? { ...input, command: invocation.command, args: invocation.args, env: invocation.env }
          : input;
      }
      const executable = yield* resolveCommandPath(input.command, { env });
      if (executable === null) return input;
      const resolved = yield* fs.realPath(executable);
      const script = /\.(?:cmd|ps1)$/iu.test(resolved)
        ? path.join(path.dirname(resolved), "node_modules/@ee/code-cli/dist/main.js")
        : resolved;
      const source = yield* fs.readFileString(script).pipe(Effect.orElseSucceed(() => ""));
      if (!/^#![^\r\n]*\bnode(?:\s|$)/u.test(source)) return input;
      // The npm shebang otherwise picks an old shell Node without fetch and reports false offline auth.
      const node = yield* resolveNodeExecutable("Meituan Code", env);
      return {
        ...input,
        command: node,
        args: !(input.args[0] === "auth" && input.args[1] === "logout")
          ? ["-e", oidcRefreshBootstrap, script, ...input.args]
          : [script, ...input.args],
        env: { ...input.env, ELECTRON_RUN_AS_NODE: "1" },
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new VcsProcessSpawnError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              cause,
            }),
        ),
      ),
  );
});

export const makeRecoverMcmAuthentication = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const resolveCommand = yield* makeResolveMCodeCommand;
  const meituanOidc = yield* MeituanOidcService;
  return Effect.fn("MCodeRuntime.recoverMcmAuthentication")(function* (
    input: ProcessRunner.ProcessRunInput & { readonly operation: string; readonly cwd: string },
    result: ProcessRunner.ProcessRunOutput,
  ) {
    const readable =
      (input.args[0] === "user" && input.args[1] === "my") ||
      (input.args[0] === "plan" && input.args[1] === "detail") ||
      (input.args[0] === "event" && ["get", "list"].includes(input.args[1] ?? ""));
    if (
      input.command !== "mcm" ||
      !readable ||
      result.code === 0 ||
      result.code === null ||
      result.code === 42 ||
      result.timedOut ||
      result.stdoutTruncated ||
      result.stderrTruncated ||
      !/认证失败|无法获取 SSO|not authenticated|unauthori[sz]ed|auth[^\r\n]*(?:expired|failed)|token[^\r\n]*(?:expired|invalid)|\b40[13]\b/iu.test(
        `${result.stderr}\n${result.stdout}`,
      )
    )
      return result;

    const run = Effect.fn("MCodeRuntime.recoverMcmAuthentication.run")(function* (
      args: ReadonlyArray<string>,
    ) {
      const invocation = yield* resolveCommand({
        operation: input.operation,
        command: input.command,
        cwd: input.cwd,
        args,
        env: { ...input.env },
      });
      return yield* runner.run({
        ...input,
        ...invocation,
        // Allow MCM's MOA probe and 120-second OIDC login to finish.
        timeout: args[0] === "login" ? "3 minutes" : input.timeout,
      });
    });
    const refreshed = yield* run(["refresh"]);
    if (
      refreshed.code === 42 ||
      refreshed.timedOut ||
      refreshed.stdoutTruncated ||
      refreshed.stderrTruncated
    )
      return refreshed;
    if (refreshed.code !== 0) {
      // Fallback: exchange a fresh MCM token from the shared universal Meituan OIDC root session
      // so MCM recovers without browser cookies or interactive re-login (including headless servers).
      const exchangedToken = yield* meituanOidc
        .tokenExchange(MEITUAN_OIDC_AUDIENCE_MCM, { forceRefresh: true })
        .pipe(Effect.orElseSucceed(() => null));
      let injected = false;
      if (exchangedToken) {
        const tokenLogin = yield* run(["login", "--token", exchangedToken]);
        injected = tokenLogin.code === 0 && !tokenLogin.timedOut;
      }
      if (!injected) {
        const login = yield* run(["login"]);
        if (login.code !== 0 || login.timedOut || login.stdoutTruncated || login.stderrTruncated)
          return login;
      }
    }
    return yield* run(input.args);
  });
});
