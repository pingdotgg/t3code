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

// @mtfe/sso-web-oidc-base fires a background /websso/report fetch whose detached .finally()
// crashes ones2/mcm/code-cli via unhandledRejection whenever telemetry fails.
const ssoReportSuppressSnippet = `
const rawFetch = globalThis.fetch;
if (typeof rawFetch === "function" && typeof Response === "function") {
  globalThis.fetch = function (input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    if (typeof url === "string" && /^https:\\/\\/ssosv(?:\\.[^/]+)?\\.sankuai\\.com\\/websso\\/report(?:[?#]|$)/u.test(url)) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return rawFetch.apply(this, arguments);
  };
}
`;

const requirementCliBootstrap = `
${ssoReportSuppressSnippet}
const cli = process.argv[1];
process.argv = [process.execPath, cli, ...process.argv.slice(2)];
import(require("node:url").pathToFileURL(cli).href).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;

const MCODE_OIDC_REFRESH_COOLDOWN_MS = 10 * 60_000;
const MCODE_OIDC_JWT_EXPIRY_MARGIN_MS = 5 * 60_000;

// Keep refresh inside the installed CLI runtime so its SDK and encrypted token store stay aligned,
// while skipping network refresh when the stored access token is already fresh.
const oidcRefreshBootstrap = `
${ssoReportSuppressSnippet}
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
      const hasAccessToken = typeof saved.access_token === "string" && saved.access_token.trim().length > 0;
      let needsRefresh = !hasAccessToken;
      if (!needsRefresh) {
        let checkedExp = false;
        const parts = saved.access_token.split(".");
        if (parts.length === 3) {
          try {
            const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
            if (typeof payload?.exp === "number") {
              checkedExp = true;
              needsRefresh = payload.exp * 1000 - Date.now() <= ${MCODE_OIDC_JWT_EXPIRY_MARGIN_MS};
            }
          } catch {}
        }
        if (!checkedExp) {
          const freshAt = typeof saved.modified_at === "number" ? saved.modified_at : 0;
          needsRefresh = !freshAt || Date.now() - freshAt >= ${MCODE_OIDC_REFRESH_COOLDOWN_MS};
        }
      }
      if (needsRefresh) {
        const { SSOCliClient, SSOAccessEnvType } = cliRequire("@mtfe/sso-web-oidc-cli");
        const sdk = new SSOCliClient({
          clientId: "f32a546874",
          accessEnv: SSOAccessEnvType.product,
          tokenStorage: {
            get: async () => saved,
            set: async (token) => { saved = { ...saved, ...token, modified_at: Date.now() }; storage.save(saved); },
          },
        });
        await sdk.refresh();
      }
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
        if (!invocation) return input;
        const scriptIndex = invocation.args.length - input.args.length - 1;
        const args =
          invocation.command === invocation.node && scriptIndex >= 0
            ? [
                ...invocation.args.slice(0, scriptIndex),
                "-e",
                requirementCliBootstrap,
                ...invocation.args.slice(scriptIndex),
              ]
            : invocation.args;
        return { ...input, command: invocation.command, args, env: invocation.env };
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
      const skipRefresh =
        (input.args[0] === "auth" && input.args[1] === "logout") || input.args[0] === "--version";
      const bootstrap = skipRefresh ? requirementCliBootstrap : oidcRefreshBootstrap;
      return {
        ...input,
        command: node,
        args: ["-e", bootstrap, script, ...input.args],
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
