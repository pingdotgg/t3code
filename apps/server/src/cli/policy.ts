import * as Console from "effect/Console";
import { SERVER_EXIT_CODE_MANAGED_POLICY } from "@t3tools/contracts/desktopBootstrap";
import { type ManagedPolicyDocument, ManagedPolicyRemote } from "@t3tools/contracts/managedPolicy";
import {
  ManagedPolicyFileError,
  readManagedPolicyFile,
  signRemotePolicy,
} from "@t3tools/shared/managedPolicyFile";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as CliError from "effect/cli/CliError";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { listManageableSettings } from "../policy/managedSettings.ts";
import { macosProfile, windowsAdml, windowsAdmx } from "../policy/policyTemplates.ts";
import { expandHomePath } from "../os-jank.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

const isManagedPolicyFileError = Schema.is(ManagedPolicyFileError);

/** Without a cause, the message is the whole story: print it, not a stack. */
const explainInvalidPolicy = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(effect, isManagedPolicyFileError, (error) =>
    Effect.fail(
      error.cause === undefined
        ? Object.assign(new CliError.UserError({ cause: error, userMessage: error.message }), {
            [Runtime.errorExitCode]: SERVER_EXIT_CODE_MANAGED_POLICY,
          })
        : error,
    ),
  );

const describePolicy = (
  policy: ManagedPolicy.ManagedPolicy["Service"],
  loaded: Effect.Success<ReturnType<typeof ManagedPolicy.loadedPolicy>>,
) => {
  const { document } = policy;
  if (document === undefined || loaded === null) {
    return "No managed policy on this machine. Every setting belongs to the user.\n";
  }
  const settings = Object.entries(document.settings ?? {});
  const lines = [
    `Managed by ${document.organization} (${policy.path}, fingerprint ${loaded.fingerprint}).`,
    ...(document.supportUrl === undefined ? [] : [`Support: ${document.supportUrl}`]),
    "",
    settings.length === 0 ? "No managed settings." : "Settings:",
    ...settings.map(
      ([path, setting]) =>
        `  ${path} = ${JSON.stringify(setting.value)} (${setting.locked ? "locked" : "default"})`,
    ),
  ];
  if (document.limits !== undefined) {
    lines.push("", "Limits:", JSON.stringify(document.limits, null, 2));
  }
  return `${lines.join("\n")}\n`;
};

/** Whether the server running from this T3 home loaded the installed policy, which waits for a restart. */
export const describeRunningServer = Effect.fn("cli.policy.describeRunningServer")(function* (
  statePath: string,
  installed: Effect.Success<ReturnType<typeof ManagedPolicy.loadedPolicy>>,
) {
  const state = yield* readPersistedServerRuntimeState(statePath);
  if (Option.isNone(state) || !isProcessAlive(state.value.pid)) {
    return "No T3 Code server is running from this T3 home. The installed policy applies when one starts.";
  }
  const { pid, startedAt, managedPolicy: loaded } = state.value;
  const server = `The running server (pid ${pid}, started ${startedAt})`;
  if (loaded === undefined) {
    return `${server} does not report which policy it loaded. Restart it to apply the installed policy.`;
  }
  if ((loaded?.fingerprint ?? null) === (installed?.fingerprint ?? null)) {
    return loaded === null
      ? `${server} runs without a policy, as installed.`
      : `${server} loaded this policy.`;
  }
  const what =
    loaded === null
      ? "no policy"
      : `${loaded.organization}'s policy from ${loaded.source} (fingerprint ${loaded.fingerprint})`;
  return `${server} loaded ${what}. Restart T3 Code to apply the installed policy.`;
});

const showCommand = Command.make("show", projectLocationFlags).pipe(
  Command.withDescription(
    "Show the policy installed on this machine, and whether the running server loaded it.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.show")(function* (flags) {
      // The command prints the policy itself; the server's startup log line would repeat it.
      const policy = yield* ManagedPolicy.ManagedPolicy.pipe(
        Effect.provide(
          ManagedPolicy.layer.pipe(
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
          ),
        ),
      );
      const installed = yield* ManagedPolicy.loadedPolicy(policy);
      yield* Console.log(describePolicy(policy, installed));
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
      yield* Console.log(yield* describeRunningServer(config.serverRuntimeStatePath, installed));
    }, explainInvalidPolicy),
  ),
);

const checkCommand = Command.make("check", {
  file: Argument.String("file").pipe(Argument.withDescription("Policy file to validate.")),
}).pipe(
  Command.withDescription("Validate a policy file before deploying it."),
  Command.withHandler(
    Effect.fn("cli.policy.check")(function* ({ file }) {
      const policyFile = yield* expandHomePath(file);
      // Startup treats a missing file as no policy; a draft that is not there checks nothing.
      if (!(yield* (yield* FileSystem.FileSystem).exists(policyFile))) {
        return yield* new CliError.UserError({
          cause: file,
          userMessage: `No policy file at ${file}.`,
        });
      }
      const policy = yield* ManagedPolicy.load(policyFile);
      yield* Console.log(describePolicy(policy, yield* ManagedPolicy.loadedPolicy(policy)));
    }, explainInvalidPolicy),
  ),
);

const SAMPLE_POLICY: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { maxRuntimeMode: "auto-accept-edits", clients: ["desktop"], telemetry: false },
};

const templatesCommand = Command.make("templates", {
  directory: Argument.String("directory").pipe(
    Argument.withDescription("Directory to write the templates to."),
  ),
  policy: Flag.String("policy").pipe(
    Flag.withDescription("Policy file to put in the macOS profile. Default: a small sample."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Write the Windows Group Policy template and a macOS configuration profile.",
  ),
  Command.withHandler(
    Effect.fn("cli.policy.templates")(function* ({ directory, policy }) {
      // path.join("", ...) writes into the current folder, which the user did not name.
      if (directory.trim().length === 0) {
        return yield* new CliError.UserError({
          cause: directory,
          userMessage: "The output directory cannot be empty.",
        });
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let document = SAMPLE_POLICY;
      if (Option.isSome(policy)) {
        const file = yield* expandHomePath(policy.value);
        if (!(yield* fs.exists(file))) {
          return yield* new CliError.UserError({
            cause: policy.value,
            userMessage: `No policy file at ${policy.value}.`,
          });
        }
        // A pointer goes into the profile as it is; only what it points at is a policy to vet.
        const written = yield* readManagedPolicyFile(file);
        if (written?.remote === undefined) yield* ManagedPolicy.fromDocument(file, written);
        if (written !== undefined) document = written;
      }
      const random = yield* SecureRandom.SecureRandom;
      const profile = macosProfile(document, {
        profile: yield* random.uuidV4().pipe(Effect.orDie),
        payload: yield* random.uuidV4().pipe(Effect.orDie),
      });
      if (profile._tag === "Invalid") {
        return yield* new CliError.UserError({ cause: document, userMessage: profile.reason });
      }
      const outputDir = yield* expandHomePath(directory);
      const files = [
        [path.join(outputDir, "windows", "t3code.admx"), windowsAdmx()],
        [path.join(outputDir, "windows", "en-US", "t3code.adml"), windowsAdml()],
        [path.join(outputDir, "macos", "t3code.mobileconfig"), profile.profile],
      ] as const;
      for (const [file, contents] of files) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, contents);
        yield* Console.log(file);
      }
    }, explainInvalidPolicy),
  ),
);

const signCommand = Command.make("sign", {
  file: Argument.String("file").pipe(Argument.withDescription("Policy file to sign.")),
  key: Flag.String("key").pipe(
    Flag.withDescription("Ed25519 private key, a PKCS#8 PEM file (openssl genpkey)."),
  ),
  url: Flag.String("url").pipe(
    Flag.withSchema(ManagedPolicyRemote.fields.url),
    Flag.withDescription("The https URL the result will be served from, as in the pointer."),
  ),
}).pipe(
  Command.withDescription("Print a policy signed for a machine that points at a remote policy."),
  Command.withHandler(
    Effect.fn("cli.policy.sign")(function* ({ file, key, url }) {
      const fs = yield* FileSystem.FileSystem;
      const policyFile = yield* expandHomePath(file);
      const document = yield* readManagedPolicyFile(policyFile);
      if (document === undefined || document.remote !== undefined) {
        return yield* new CliError.UserError({
          cause: file,
          userMessage:
            document === undefined
              ? `No policy file at ${file}.`
              : `${file} points at a remote policy. Sign the policy to publish there instead.`,
        });
      }
      yield* ManagedPolicy.fromDocument(policyFile, document);
      const token = yield* signRemotePolicy({
        document,
        url,
        privateKey: Redacted.make(yield* fs.readFileString(yield* expandHomePath(key))),
      });
      yield* Console.log(Redacted.value(token));
    }, explainInvalidPolicy),
  ),
);

const describeManageableSettings = () =>
  listManageableSettings()
    .map(
      ([path, value]) =>
        `${path} = ${value === undefined ? "(no default)" : JSON.stringify(value)}`,
    )
    .join("\n");

const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("List the settings a policy can manage, with their defaults."),
  Command.withHandler(() => Console.log(describeManageableSettings())),
);

export const policyCommand = Command.make("policy").pipe(
  Command.withDescription("Inspect the administrator's managed policy."),
  Command.withSubcommands([
    showCommand,
    checkCommand,
    settingsCommand,
    templatesCommand,
    signCommand,
  ]),
  Command.provide(FetchHttpClient.layer),
);
