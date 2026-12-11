import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as CliLogin from "@t3tools/provider-core/server/cliLogin";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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

const PiAuthCheck = Schema.fromJsonString(
  Schema.Struct({ status: Schema.String, authType: Schema.optional(Schema.String) }),
);
const decodePiAuthCheck = Schema.decodeUnknownOption(PiAuthCheck);

export const makePiAuth = Effect.fn("makePiAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly launchArgs: string;
  readonly home: string;
  /** The version the status probe last read, which keys the cached `pi auth` capability. */
  readonly version: Effect.Effect<string | null>;
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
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
  const run = (args: ReadonlyArray<string>) =>
    CliLogin.runCliCommand(command, args, environment).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
  // `pi auth login` and `pi auth logout` arrived in Pi 1.5.1; `pi auth check` in 0.84.1.
  let shellLoginProbe: { readonly version: string; readonly supported: boolean } | undefined;
  const hasShellLogin = Effect.gen(function* () {
    const version = yield* options.version;
    if (version !== null && shellLoginProbe?.version === version) return shellLoginProbe.supported;
    const help = yield* run(["auth", "--help"]);
    if (Option.isNone(help)) return false;
    const supported = /\bauth login\b/.test(help.value.stdout);
    if (version !== null) shellLoginProbe = { version, supported };
    return supported;
  });
  const check = (provider: string) =>
    run(["auth", "check", "--provider", provider, "--json", "--no-refresh"]).pipe(
      Effect.map((result) =>
        Option.flatMap(result, (output) => decodePiAuthCheck(output.stdout.trim())),
      ),
    );
  return yield* CliLogin.makeCliLoginAuth({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `pi:${agentDir}` },
    runtime: Effect.succeed({ binaryPath: command, environment }),
    cwd: options.cwd,
    methods: hasShellLogin.pipe(
      Effect.map((supported) =>
        PI_ACCOUNT_LOGINS.map((login) =>
          supported
            ? {
                id: login.id,
                name: login.name,
                description: null,
                args: ["auth", "login", login.id],
              }
            : {
                id: login.id,
                name: login.name,
                description: `Type /login ${login.id} in Pi, finish signing in, then type /quit.`,
                args: ["--no-session"],
                detectSignIn: false,
              },
        ),
      ),
    ),
    verify: (provider) =>
      check(provider).pipe(
        Effect.flatMap((result) =>
          Option.exists(result, (check) => check.status === "ready")
            ? Effect.void
            : Effect.fail(
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "verify",
                  detail: "Pi did not save a sign-in for this account.",
                }),
              ),
        ),
        Effect.ensuring(options.onChanged),
      ),
    // Removes account sign-ins only; API keys and environment variables stay.
    logout: Effect.forEach(
      PI_ACCOUNT_LOGINS,
      (login) =>
        check(login.id).pipe(
          // Pi prints `invalid` when it cannot read its credentials, which proves nothing is gone.
          Effect.map(
            Option.filter((check) => check.status === "ready" || check.status === "not_ready"),
          ),
          Effect.flatMap((result) =>
            Option.isNone(result)
              ? Effect.fail(
                  new ProviderSetupError({
                    instanceId: options.instanceId,
                    operation: "logout",
                    detail: `Pi could not read whether ${login.name} is signed in, so it was not signed out. Run pi auth check --provider ${login.id} to see why.`,
                  }),
                )
              : result.value.authType === "oauth"
                ? Effect.filterOrFail(
                    hasShellLogin,
                    (supported) => supported,
                    () =>
                      new ProviderSetupError({
                        instanceId: options.instanceId,
                        operation: "logout",
                        detail: `This Pi version cannot sign out from T3 Code. Run /logout ${login.id} in Pi, or update Pi.`,
                      }),
                  ).pipe(
                    Effect.andThen(run(["auth", "logout", login.id])),
                    Effect.flatMap((output) =>
                      Option.exists(output, (output) => output.code === 0)
                        ? Effect.void
                        : Effect.fail(
                            new ProviderSetupError({
                              instanceId: options.instanceId,
                              operation: "logout",
                              detail: `Pi could not sign out of ${login.name}.`,
                            }),
                          ),
                    ),
                  )
                : Effect.void,
          ),
        ),
      { discard: true },
    ).pipe(Effect.ensuring(options.onChanged)),
  });
});
