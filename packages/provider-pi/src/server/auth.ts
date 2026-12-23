import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as CliLogin from "@t3tools/provider-core/server/cliLogin";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolvePiLaunchArgs } from "./mcpInjection.ts";
import { piHome } from "./usage.ts";

/** Pi's account sign-ins (docs/subscriptions.md); API keys stay in Pi's own `/login`. */
const PI_ACCOUNT_LOGINS = [
  { id: "openai-codex", name: "ChatGPT plan (Codex)" },
  { id: "openai", name: "ChatGPT plan" },
  { id: "github-copilot", name: "GitHub Copilot" },
  { id: "google-ai-ultra", name: "Google AI Ultra plan" },
  { id: "kimi-coding", name: "Kimi Code" },
  { id: "meta", name: "Meta Muse" },
  { id: "xai", name: "SuperGrok or X Premium" },
] as const;

// Pi reports "invalid" when the profile cannot be read. Only trust explicit answers.
const decodePiAuthCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literals(["ready", "not_ready"]),
      authType: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
    }),
  ),
);

export const checkPiAuth = Effect.fn("PiAuth.check")(function* (
  command: string,
  environment: NodeJS.ProcessEnv,
  provider: string,
  timeoutMs?: number,
) {
  const result = yield* CliLogin.runCliCommand(
    command,
    ["auth", "check", "--provider", provider, "--json", "--no-refresh"],
    environment,
    timeoutMs,
  );
  return Option.flatMap(result, (output) => decodePiAuthCheck(output.stdout));
});

export const piAuthAgentDir = Effect.fn("PiAuth.agentDir")(function* (
  launchArgs: string,
  environment: NodeJS.ProcessEnv,
) {
  const args = resolvePiLaunchArgs(launchArgs, environment);
  if (!args.ok) return;
  const path = yield* Path.Path;
  const home = piHome(environment, yield* HostProcess.HomeDirectory, yield* HostProcess.Platform);
  const dir = args.environment.PI_CODING_AGENT_DIR || "~/.pi/agent";
  // Relative profiles follow each turn's workspace. Settings has no workspace to resolve them in.
  const expanded = expandHomePath(dir, home);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : undefined;
});

export const makePiAuth = Effect.fn("makePiAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly agentDir: string;
  readonly onChanged: Effect.Effect<void>;
}) {
  const command = options.binaryPath || "pi";
  const environment = { ...options.environment, PI_CODING_AGENT_DIR: options.agentDir };
  // Pi before 1.5.1 has auth check but only supports interactive /login and /logout.
  const hasShellLogin = CliLogin.runCliCommand(command, ["auth", "--help"], environment).pipe(
    Effect.map((help) => Option.exists(help, (output) => /\bauth login\b/.test(output.stdout))),
  );
  return yield* CliLogin.makeCliLoginAuth({
    instanceId: options.instanceId,
    credentialKey: `pi:${options.agentDir}`,
    binaryPath: command,
    environment,
    cwd: options.cwd,
    methods: PI_ACCOUNT_LOGINS.map(({ id, name }) => ({
      id,
      name,
      login: hasShellLogin.pipe(
        Effect.map((supported) =>
          supported
            ? { args: ["auth", "login", id] }
            : {
                args: ["--no-session"],
                terminalInstructions: `Type /login ${id}, finish signing in, then type /quit.`,
              },
        ),
      ),
    })),
    isSignedIn: (provider) =>
      checkPiAuth(command, environment, provider).pipe(
        Effect.map((result) =>
          Option.exists(result, (check) => check.status === "ready" && check.authType === "oauth"),
        ),
      ),
    onChanged: options.onChanged,
    logoutCommands: Effect.gen(function* () {
      const commands = [];
      const canLogout = yield* Effect.cached(hasShellLogin);
      for (const { id, name } of PI_ACCOUNT_LOGINS) {
        const result = yield* checkPiAuth(command, environment, id);
        if (Option.isNone(result))
          return yield* new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "logout",
            detail: `Pi could not read whether ${name} is signed in, so it was not signed out. Run pi auth check --provider ${id} to see why.`,
          });
        // Pi's logout also removes stored API keys.
        if (result.value.authType !== "oauth") continue;
        if (!(yield* canLogout))
          return yield* new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "logout",
            detail: `This Pi version cannot sign out from T3 Code. Run /logout ${id} in Pi, or update Pi.`,
          });
        commands.push({
          args: ["auth", "logout", id],
          detail: `Pi could not sign out of ${name}.`,
        });
      }
      return commands;
    }),
  });
});
