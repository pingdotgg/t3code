import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as CliLogin from "@t3tools/provider-core/server/cliLogin";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { piHome, piLaunchAgentDir } from "./usage.ts";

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

export const makePiAuth = Effect.fn("makePiAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly launchArgs: string;
  readonly home: string;
  readonly onChanged: Effect.Effect<void>;
}) {
  const path = yield* Path.Path;
  const command = options.binaryPath || "pi";
  const home = piHome(options.environment, options.home, yield* HostProcess.Platform);
  // `--agent-dir` in launch args moves Pi's profile, auth.json included.
  const launchAgentDir = piLaunchAgentDir(options.launchArgs);
  const environment =
    launchAgentDir === undefined
      ? options.environment
      : {
          ...options.environment,
          PI_CODING_AGENT_DIR: path.resolve(options.cwd, expandHomePath(launchAgentDir, home)),
        };
  const configuredAgentDir = environment.PI_CODING_AGENT_DIR?.trim();
  const agentDir = configuredAgentDir
    ? path.resolve(expandHomePath(configuredAgentDir, home))
    : path.join(home, ".pi", "agent");
  // Pi before 1.5.1 has auth check but only supports interactive /login and /logout.
  const hasShellLogin = CliLogin.runCliCommand(command, ["auth", "--help"], environment).pipe(
    Effect.map((help) => Option.exists(help, (output) => /\bauth login\b/.test(output.stdout))),
  );
  return yield* CliLogin.makeCliLoginAuth({
    instanceId: options.instanceId,
    credentialKey: `pi:${agentDir}`,
    runtime: Effect.succeed({ binaryPath: command, environment }),
    cwd: options.cwd,
    methods: PI_ACCOUNT_LOGINS.map(({ id, name }) => ({
      id,
      name,
      description: `If Pi opens its terminal, type /login ${id}, finish signing in, then type /quit.`,
      login: hasShellLogin.pipe(
        Effect.map((supported) =>
          supported
            ? { args: ["auth", "login", id] }
            : { args: ["--no-session"], detectSignIn: false },
        ),
      ),
    })),
    isSignedIn: (provider) =>
      checkPiAuth(command, environment, provider).pipe(
        Effect.map((result) => Option.exists(result, (check) => check.status === "ready")),
      ),
    onChanged: options.onChanged,
    logout: Effect.fn("PiAuth.logout")(function* (run) {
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
        yield* run(["auth", "logout", id], `Pi could not sign out of ${name}.`);
      }
    }),
  });
});
