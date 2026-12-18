import * as Console from "effect/Console";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProviderPluginSource from "../plugins/ProviderPluginSource.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { listManageableSettings } from "../policy/managedSettings.ts";
import { macosProfile, windowsAdml, windowsAdmx } from "../policy/policyTemplates.ts";
import { expandHomePath } from "../os-jank.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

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
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
      // The command prints the policy itself; the server's startup log line would repeat it.
      const policy = yield* ManagedPolicy.ManagedPolicy.pipe(
        Effect.provide(
          ManagedPolicy.layer.pipe(
            Layer.provide(ProviderPluginSource.layer),
            Layer.provide(ServerConfig.layer(config)),
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
          ),
        ),
      );
      const installed = yield* ManagedPolicy.loadedPolicy(policy);
      yield* Console.log(describePolicy(policy, installed));
      yield* Console.log(yield* describeRunningServer(config.serverRuntimeStatePath, installed));
    }),
  ),
);

const readPolicy = Effect.fn("cli.policy.read")(function* (
  file: string,
  flags: Parameters<typeof resolveCliAuthConfig>[0],
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    prepareDirectories: false,
  });
  const drivers = yield* ProviderPluginSource.driverKinds.pipe(
    Effect.provide(ProviderPluginSource.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
  );
  return yield* ManagedPolicy.load(file).pipe(
    Effect.provideService(ManagedProviders.ContributedDrivers, drivers),
  );
});

const checkCommand = Command.make("check", {
  ...projectLocationFlags,
  file: Argument.String("file").pipe(Argument.withDescription("Policy file to validate.")),
}).pipe(
  Command.withDescription("Validate a policy file before deploying it."),
  Command.withHandler(
    Effect.fn("cli.policy.check")(function* ({ file, ...flags }) {
      const policyFile = yield* expandHomePath(file);
      // Startup treats a missing file as no policy; a draft that is not there checks nothing.
      if (!(yield* (yield* FileSystem.FileSystem).exists(policyFile))) {
        return yield* new CliError.UserError({
          cause: file,
          userMessage: `No policy file at ${file}.`,
        });
      }
      const policy = yield* readPolicy(policyFile, flags);
      yield* Console.log(describePolicy(policy, yield* ManagedPolicy.loadedPolicy(policy)));
    }),
  ),
);

const SAMPLE_POLICY: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { maxRuntimeMode: "auto-accept-edits", clients: ["desktop"], telemetry: false },
};

const templatesCommand = Command.make("templates", {
  ...projectLocationFlags,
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
    Effect.fn("cli.policy.templates")(function* ({ directory, policy, ...flags }) {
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
        const loaded = (yield* readPolicy(file, flags)).document;
        if (loaded !== undefined) document = loaded;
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
    }),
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
  Command.withSubcommands([showCommand, checkCommand, settingsCommand, templatesCommand]),
);
