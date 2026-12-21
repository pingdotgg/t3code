import * as NodeModule from "node:module";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { TARGETS_DIR, staleRuntime, writeLauncher } from "./AgentDeviceShim.ts";

/** Argent's home for T3 Code's server, apart from the user's own ~/.argent. */
export const argentHomeDir = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "device", "argent");

/** How long Argent keeps a session's claim on a device after its last command. */
export const ARGENT_CLAIM_IDLE_SECONDS = 60;

/**
 * Set for every Argent process T3 Code starts. The cloud variables are emptied because
 * `server start` records its server without a cloud profile, and with any of them set
 * `server stop` looks under one and misses it. Argent reads an empty value as unset.
 */
export const ARGENT_ENVIRONMENT = {
  ARGENT_DISABLE_UPDATE_CHECK: "1",
  ARGENT_TELEMETRY: "0",
  ARGENT_CLOUD_URL: "",
  ARGENT_CLOUD_API_KEY: "",
  ARGENT_CLOUD_SESSION: "",
  SIM_REMOTE_SESSION: "",
} as const;

/** The line `argent server start --json` prints once the server listens. */
export const decodeArgentServerStart = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String, token: Schema.String })),
);

interface ArgentLauncherInput {
  readonly entryPath: string;
  readonly url: string;
  readonly token: string;
  readonly home: string;
  readonly session: string;
  readonly udid: string;
}

const launcherSource = (
  node: string,
  input: ArgentLauncherInput,
) => `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
const entry = ${JSON.stringify(input.entryPath)};
const url = new URL(${JSON.stringify(input.url)});
const token = ${JSON.stringify(input.token)};
const args = process.argv.slice(2);
const name = args[0] ?? "";
if (!existsSync(entry)) {
  console.error(${JSON.stringify(staleRuntime("argent"))});
  process.exit(1);
}
const failure = await fetch(new URL("/tools", url), {
  method: "HEAD",
  headers: { authorization: "Bearer " + token },
  signal: AbortSignal.timeout(3000),
}).then(
  response => (response.ok ? undefined : "HTTP " + response.status),
  error => error.cause?.code ?? error.name,
);
if (failure === "EPERM" || failure === "EACCES") {
  console.error("This shell cannot reach T3 Code's Argent server at " + url.host + " (" + failure + "): a network sandbox is blocking localhost. Run this command again with network access, outside the sandbox.");
  process.exit(1);
}
if (failure) {
  console.error("T3 Code's Argent server at " + url.host + " is not reachable from this shell (" + failure + "). Call device_open again to restart it; if that succeeds and this repeats, this shell runs in a network sandbox, so run the command with network access, outside the sandbox.");
  process.exit(1);
}
function argentArgs() {
  if (name === "help" && args.length > 1) return ["run", args[1], "--help"];
  if (["", "help", "--help", "-h"].includes(name)) return ["tools"];
  if (["run", "tools", "--version", "-v"].includes(name)) return args;
  return ["run", ...args];
}
const command = argentArgs();
const env = {
  ...process.env,
  ...${JSON.stringify(ARGENT_ENVIRONMENT)},
  ELECTRON_RUN_AS_NODE: "1",
  ARGENT_TOOLS_URL: url.href,
  ARGENT_AUTH_TOKEN: token,
  ARGENT_HOME_DIR: ${JSON.stringify(input.home)},
  ARGENT_SESSION: ${JSON.stringify(input.session)},
  ARGENT_UDID: ${JSON.stringify(input.udid)},
};
const child = spawn(${JSON.stringify(node)}, [entry, ...command], { stdio: "inherit", env });
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
`;

/** A launcher that runs Argent tools as one session on one device, so agents pass no --udid. */
export const bindArgentLauncher = Effect.fn("Argent.bindLauncher")(function* (input: {
  readonly entryPath: string;
  readonly url: string;
  readonly token: string;
  readonly stateDir: string;
  readonly session: string;
  readonly udid: string;
}) {
  const path = yield* Path.Path;
  return yield* writeLauncher({
    stateDir: input.stateDir,
    dir: path.join(input.stateDir, TARGETS_DIR, input.session),
    command: "argent",
    source: (node) => launcherSource(node, { ...input, home: argentHomeDir(path, input.stateDir) }),
  });
});

export type ArgentClaimOutcome =
  | { readonly status: "claimed" | "failed" }
  /** `message` is Argent's: who has the device and when their claim ends. */
  | { readonly status: "in-use"; readonly message: string };

export class ArgentSdkError extends Schema.TaggedError<ArgentSdkError>()("ArgentSdkError", {
  operation: Schema.String,
  /** The `ArgentToolError` code, when the tool-server sent one. */
  code: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** The part of Argent's SDK, `@swmansion/argent/client`, that T3 Code calls. */
interface ArgentSdk {
  readonly createArgentClient: (options: {
    readonly homeDir: string;
    readonly toolsUrl?: string;
    readonly authToken?: string;
  }) => {
    readonly listTools: (options: { readonly signal: AbortSignal }) => Promise<unknown>;
    readonly callTool: (
      name: string,
      args: Record<string, unknown>,
      options: { readonly session: string; readonly signal: AbortSignal },
    ) => Promise<unknown>;
  };
  readonly ArgentToolError: abstract new (...args: never) => Error & { readonly code?: string };
}

const requireInstalled = NodeModule.createRequire(import.meta.url);

/** Argent's SDK from the install at `entryPath`, for the server at `toolsUrl`. */
export const makeArgentClient = Effect.fn("Argent.makeClient")(function* (input: {
  readonly entryPath: string;
  readonly homeDir: string;
  readonly toolsUrl: string;
  readonly authToken: string;
}) {
  const path = yield* Path.Path;
  const { sdk, client } = yield* Effect.try({
    try: () => {
      const sdk = requireInstalled(
        path.join(path.dirname(input.entryPath), "client.js"),
      ) as ArgentSdk;
      return { sdk, client: sdk.createArgentClient(input) };
    },
    catch: (cause) => new ArgentSdkError({ operation: "load", cause }),
  });
  const attempt = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new ArgentSdkError({
          operation,
          code: cause instanceof sdk.ArgentToolError ? cause.code : undefined,
          cause,
        }),
    });
  const call = (tool: string, session: string, args: Record<string, unknown>) =>
    attempt(tool, (signal) => client.callTool(tool, args, { session, signal })).pipe(
      Effect.timeout(Duration.seconds(30)),
    );
  return {
    healthy: attempt("listTools", (signal) => client.listTools({ signal })).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.retry({ times: 1 }),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
    claim: (session: string, udid: string) =>
      call("claim-device", session, { udid }).pipe(
        Effect.as<ArgentClaimOutcome>({ status: "claimed" }),
        Effect.catchIf(
          (error) => error._tag === "ArgentSdkError" && error.code === "DEVICE_IN_USE",
          (error) =>
            Effect.succeed<ArgentClaimOutcome>({ status: "in-use", message: error.message }),
        ),
      ),
    release: (session: string, udid: string) => call("release-device", session, { udid }),
  };
});
export type ArgentClient = Effect.Success<ReturnType<typeof makeArgentClient>>;
