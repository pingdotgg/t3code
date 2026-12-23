import { ManagedPolicyRemote } from "@t3tools/contracts/managedPolicy";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Argument, Command, Flag } from "effect/cli";
import { projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./policy.ts"));

export type ShowPolicyFlags = Command.Command.Config.Infer<typeof projectLocationFlags>;

const showCommand = Command.make("show", projectLocationFlags).pipe(
  Command.withDescription(
    "Show the policy installed on this machine, and whether the running server loaded it.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.showPolicy(flags))),
);

const checkFlags = {
  file: Argument.String("file").pipe(Argument.withDescription("Policy file to validate.")),
};
export type CheckPolicyFlags = Command.Command.Config.Infer<typeof checkFlags>;

const checkCommand = Command.make("check", checkFlags).pipe(
  Command.withDescription("Validate a policy file before deploying it."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.checkPolicy(flags))),
);

const templatesFlags = {
  directory: Argument.String("directory").pipe(
    Argument.withDescription("Directory to write the templates to."),
  ),
  policy: Flag.String("policy").pipe(
    Flag.withDescription("Policy file to put in the macOS profile. Default: a small sample."),
    Flag.optional,
  ),
};
export type WritePolicyTemplatesFlags = Command.Command.Config.Infer<typeof templatesFlags>;

const templatesCommand = Command.make("templates", templatesFlags).pipe(
  Command.withDescription(
    "Write the Windows Group Policy template and a macOS configuration profile.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.writePolicyTemplates(flags)),
  ),
);

const signFlags = {
  file: Argument.String("file").pipe(Argument.withDescription("Policy file to sign.")),
  key: Flag.String("key").pipe(
    Flag.withDescription("Ed25519 private key, a PKCS#8 PEM file (openssl genpkey)."),
  ),
  url: Flag.String("url").pipe(
    Flag.withSchema(ManagedPolicyRemote.fields.url),
    Flag.withDescription("The https URL the result will be served from, as in the pointer."),
  ),
};
export type SignPolicyFlags = Command.Command.Config.Infer<typeof signFlags>;

const signCommand = Command.make("sign", signFlags).pipe(
  Command.withDescription("Print a policy signed for a machine that points at a remote policy."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.signPolicy(flags))),
);

const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("List the settings a policy can manage, with their defaults."),
  Command.withHandler(() => Effect.flatMap(handlers, (module) => module.listPolicySettings())),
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
