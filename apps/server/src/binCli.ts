import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as CliError from "effect/cli/CliError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { setPullRequestAgentToolsRegistered } from "@t3tools/provider-core/server/pullRequestAgentTools";
import { applyCueEnvAliases } from "@t3tools/shared/cueEnv";
import packageJson from "../package.json" with { type: "json" };
import type { acpMcpBridgeCommand, acpMcpCallCommand } from "./cli/acpMcpBridge.ts";
import type { appCommand } from "./cli/app.ts";
import type { authCommand } from "./cli/auth.ts";
import type { browserCommand } from "./cli/browser.ts";
import type { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import type { mcpCommand } from "./cli/connect.ts";
import type { doctorCommand } from "./cli/doctor.ts";
import type { environmentCommand } from "./cli/environment.ts";
import type { feedbackCommand } from "./cli/feedback.ts";
import type { installCommand } from "./cli/install.ts";
import type { pairCommand } from "./cli/pair.ts";
import type { policyCommand } from "./cli/policy.ts";
import type { projectCommand } from "./cli/project.ts";
import type { serveCommand, startCommand } from "./cli/serverCommand.ts";
import { sharedServerCommandFlags } from "./cli/serverFlags.ts";
import type { serviceCommand } from "./cli/service.ts";
import type { servicePreflightCommand } from "./cli/servicePreflight.ts";
import type { speechWorkerCommand } from "./cli/speechWorker.ts";
import type { sshHelperCommand } from "./cli/sshHelper.ts";
import type { themeCommand } from "./cli/theme.ts";
import type { threadCommand } from "./cli/thread.ts";
import type { traceCommand } from "./cli/trace.ts";
import type { triageCommand } from "./cli/triage.ts";
import type { uninstallCommand } from "./cli/uninstall.ts";
import type { connectCommand, statusCommand, upCommand } from "./cli/up.ts";
import type { updateCommand } from "./cli/update.ts";
import type { usageCommand } from "./cli/usage.ts";
import type { workflowCommand } from "./cli/workflow.ts";
import { isServerRunning } from "./cli/serverStop.ts";
import { hasCloudPublicConfig } from "./cloud/hasCloudPublicConfig.ts";
import type { cutoverV1Command } from "./cli/cutover.ts";
import type { tasksCommand } from "./cli/tasks.ts";
import {
  extendConnectionAttemptTimeout,
  keepOutboundFetchOnHttp1,
  trustSystemCertificates,
} from "./outboundHttp.ts";
import {
  CORE_SERVER_PRODUCT_COMPOSITION,
  ServerProduct,
  type ExperimentalServerProductComposition,
} from "./product/ServerProduct.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const connectPublicConfigMissingMessage =
  "Cue Connect commands are unavailable: this build is missing Cue Connect public configuration.";

class ConnectPublicConfigMissingError extends CliError.UserError {
  override get message() {
    return connectPublicConfigMissingMessage;
  }
}

const connectUnavailableCommand = Command.make("connect", {
  command: Argument.String("command").pipe(Argument.variadic),
}).pipe(
  Command.withDescription("Cue Connect is unavailable in builds without public configuration."),
  Command.unlisted,
  Command.withHandler(() =>
    Effect.fail(
      new CliError.ShowHelp({
        commandPath: ["cue", "connect"],
        errors: [new ConnectPublicConfigMissingError({ cause: connectPublicConfigMissingMessage })],
      }),
    ),
  ),
);

const helpCommand = Command.make("help").pipe(
  Command.withDescription("Show command help."),
  Command.withHandler(() =>
    Effect.fail(new CliError.ShowHelp({ commandPath: ["cue"], errors: [] })),
  ),
);

// bin.ts runs the bare service invocation; this keeps flags and help working like other commands.
const serviceLauncherCommand = Command.make("__service-launcher").pipe(
  Command.unlisted,
  // The launcher owns shutdown until its child exits; `runMain` would interrupt that shutdown.
  Command.withHandler(() =>
    Effect.promise(() => import("./cli/serviceLauncher.ts")).pipe(
      Effect.flatMap(({ runServiceLauncherCli }) =>
        Effect.sync(() => void runServiceLauncherCli()),
      ),
    ),
  ),
);

function makeSubcommandStub(
  name: string,
  description?: string,
  shortDescription?: string,
  unlisted?: boolean,
) {
  const base = Command.make(name);
  const described =
    description === undefined ? base : base.pipe(Command.withDescription(description));
  const withShort =
    shortDescription === undefined
      ? described
      : described.pipe(Command.withShortDescription(shortDescription));
  return unlisted ? withShort.pipe(Command.unlisted) : withShort;
}

type LoadedCliSubcommand =
  | typeof helpCommand
  | typeof acpMcpBridgeCommand
  | typeof acpMcpCallCommand
  | typeof startCommand
  | typeof serveCommand
  | typeof appCommand
  | typeof pairCommand
  | typeof authCommand
  | typeof environmentCommand
  | typeof mcpCommand
  | typeof browserCommand
  | typeof projectCommand
  | typeof threadCommand
  | typeof feedbackCommand
  | typeof usageCommand
  | typeof workflowCommand
  | typeof upCommand
  | typeof statusCommand
  | typeof serviceCommand
  | typeof updateCommand
  | typeof installCommand
  | typeof uninstallCommand
  | typeof serviceLauncherCommand
  | typeof claudeHistoryCommand
  | typeof speechWorkerCommand
  | typeof sshHelperCommand
  | typeof servicePreflightCommand
  | typeof themeCommand
  | typeof cutoverV1Command
  | typeof tasksCommand
  | typeof traceCommand
  | typeof doctorCommand
  | typeof policyCommand
  | typeof triageCommand
  | typeof connectCommand
  | typeof connectUnavailableCommand;

type CliSubcommand = LoadedCliSubcommand | ReturnType<typeof makeSubcommandStub>;

interface LazySubcommandDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly shortDescription?: string;
  readonly unlisted?: boolean;
  readonly load: () => Promise<LoadedCliSubcommand>;
}

function makeSubcommandEntries(
  cloudEnabled: boolean,
  triage: boolean,
): ReadonlyArray<CliSubcommand | LazySubcommandDescriptor> {
  return [
    helpCommand,
    {
      name: "acp-mcp-bridge",
      description: "Bridge Cue's MCP endpoint to stdio for ACP agents.",
      unlisted: true,
      load: () => import("./cli/acpMcpBridge.ts").then((m) => m.acpMcpBridgeCommand),
    },
    {
      name: "acp-mcp-call",
      description: "Call one Cue MCP tool from an ACP agent terminal.",
      unlisted: true,
      load: () => import("./cli/acpMcpBridge.ts").then((m) => m.acpMcpCallCommand),
    },
    {
      name: "start",
      description: "Same as `t3`.",
      unlisted: true,
      load: () => import("./cli/serverCommand.ts").then((m) => m.startCommand),
    },
    {
      name: "serve",
      shortDescription: "Run Cue in this terminal, with no browser.",
      description:
        "Run Cue in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `cue pair`. To set up access from your other devices, run `cue remote`.",
      load: () => import("./cli/serverCommand.ts").then((m) => m.serveCommand),
    },
    {
      name: "app",
      description: "Open a project in the running Cue desktop app.",
      load: () => import("./cli/app.ts").then((m) => m.appCommand),
    },
    {
      name: "pair",
      description: "Mint a pairing token for a running Cue server and print it as a QR code.",
      load: () => import("./cli/pair.ts").then((m) => m.pairCommand),
    },
    {
      name: "auth",
      description: "Manage the local auth control plane for headless deployments.",
      load: () => import("./cli/auth.ts").then((m) => m.authCommand),
    },
    {
      name: "environment",
      description:
        "Name this environment, or link other Cue environments so agents here can work there.",
      load: () => import("./cli/environment.ts").then((m) => m.environmentCommand),
    },
    {
      name: "mcp",
      description: "Connect outside agents to this environment over MCP.",
      load: () => import("./cli/connect.ts").then((m) => m.mcpCommand),
    },
    {
      name: "browser",
      description: "Open pages in Cue's browser and set it up on this host.",
      load: () => import("./cli/browser.ts").then((m) => m.browserCommand),
    },
    {
      name: "project",
      description: "Manage projects.",
      load: () => import("./cli/project.ts").then((m) => m.projectCommand),
    },
    {
      name: "thread",
      description: "Start, message, and read threads on the running server.",
      load: () => import("./cli/thread.ts").then((m) => m.threadCommand),
    },
    {
      name: "usage",
      description: "Read usage and subscription limits as JSON from the running local server.",
      load: () => import("./cli/usage.ts").then((m) => m.usageCommand),
    },
    {
      name: "feedback",
      description:
        "Send feedback about Cue to the Cue team. Set Agent feedback to Automatic in Settings > Maintenance to send from the CLI. To review a report first, ask your agent in a thread.",
      load: () => import("./cli/feedback.ts").then((m) => m.feedbackCommand),
    },
    {
      name: "workflow",
      description: "Start, inspect and steer durable workflow runs on the running server.",
      load: () => import("./cli/workflow.ts").then((m) => m.workflowCommand),
    },
    {
      name: "remote",
      shortDescription: "Set up remote access and the Cue background service.",
      description:
        "Set up remote access and the Cue background service. Access flags skip the question, and routes not named keep their settings. Without a terminal, a needed restart runs without asking and stops running agent turns.",
      load: () => import("./cli/up.ts").then((m) => m.upCommand),
    },
    {
      name: "status",
      description: "Show service setup and remote access settings.",
      load: () => import("./cli/up.ts").then((m) => m.statusCommand),
    },
    {
      name: "service",
      description: "Manage the Cue background service.",
      load: () => import("./cli/service.ts").then((m) => m.serviceCommand),
    },
    {
      name: "update",
      description:
        "Download a newer cue and switch this machine to it, including the background service when one is installed.",
      load: () => import("./cli/update.ts").then((m) => m.updateCommand),
    },
    {
      // Cue: `install` links upstream's npm `t3`; the desktop app installs `cue` instead.
      name: "install",
      description: "Install this version as the `t3` command.",
      unlisted: true,
      load: () => import("./cli/install.ts").then((m) => m.installCommand.pipe(Command.unlisted)),
    },
    {
      name: "uninstall",
      description:
        "Remove cue from this machine: the background service, the launcher, and every downloaded version. Your projects and threads are kept.",
      load: () => import("./cli/uninstall.ts").then((m) => m.uninstallCommand),
    },
    serviceLauncherCommand,
    {
      name: "__claude-history",
      unlisted: true,
      load: () => import("./cli/claudeHistory.ts").then((m) => m.claudeHistoryCommand),
    },
    {
      name: "__speech-worker",
      unlisted: true,
      load: () => import("./cli/speechWorker.ts").then((m) => m.speechWorkerCommand),
    },
    {
      name: "__ssh-helper",
      unlisted: true,
      load: () => import("./cli/sshHelper.ts").then((m) => m.sshHelperCommand),
    },
    {
      name: "__service-preflight",
      unlisted: true,
      load: () => import("./cli/servicePreflight.ts").then((m) => m.servicePreflightCommand),
    },
    {
      name: "theme",
      description: "Inspect and set environment-wide theme defaults.",
      load: () => import("./cli/theme.ts").then((m) => m.themeCommand),
    },
    {
      name: "cutover-v1",
      description: "Move a Cue V1 home onto v2: back up, migrate, import, and write a report.",
      load: () => import("./cli/cutover.ts").then((m) => m.cutoverV1Command),
    },
    {
      name: "tasks",
      description: "Task system tools.",
      load: () => import("./cli/tasks.ts").then((m) => m.tasksCommand),
    },
    {
      name: "trace",
      description: "Inspect the local server trace file.",
      load: () => import("./cli/trace.ts").then((m) => m.traceCommand),
    },
    {
      name: "doctor",
      description:
        "Inspect this Cue data directory and repair it. Pauses and restarts the background service as needed.",
      load: () => import("./cli/doctor.ts").then((m) => m.doctorCommand),
    },
    {
      name: "policy",
      description: "Inspect the administrator's managed policy.",
      load: () => import("./cli/policy.ts").then((m) => m.policyCommand),
    },
    {
      // Triage files reports upstream; a product that hides it keeps the command off the help.
      name: "triage",
      description:
        "Investigate an Cue problem on this machine with Claude Code, Codex, or Antigravity, and help file a good issue.",
      unlisted: !triage,
      load: () =>
        import("./cli/triage.ts").then((m) =>
          triage ? m.triageCommand : m.triageCommand.pipe(Command.unlisted),
        ),
    },
    cloudEnabled
      ? {
          name: "connect",
          description:
            "Set up Cue Connect for this machine. Same as `cue remote --connect`. With --for, ask a signed-in device to add it instead of signing in here.",
          load: () => import("./cli/up.ts").then((m) => m.connectCommand),
        }
      : connectUnavailableCommand,
  ];
}

function isLazyDescriptor(
  entry: CliSubcommand | LazySubcommandDescriptor,
): entry is LazySubcommandDescriptor {
  return "load" in entry;
}

// Loading a subcommand whose name only appears as a flag value costs one module; missing one breaks it.
function subcommandsToLoad(args: ReadonlyArray<string>): "all" | ReadonlySet<string> {
  // The wizard and shell completions walk the whole command tree.
  return args.some((arg) => /^--(?:completions|wizard|no-wizard)(?:=|$)/.test(arg))
    ? "all"
    : new Set(args);
}

async function buildCli({
  cloudEnabled = hasCloudPublicConfig,
  triage = true,
  args,
}: {
  readonly cloudEnabled?: boolean;
  readonly triage?: boolean;
  readonly args?: ReadonlyArray<string>;
} = {}) {
  const entries = makeSubcommandEntries(cloudEnabled, triage);
  const selection = args === undefined ? "all" : subcommandsToLoad(args);

  const subcommands: ReadonlyArray<CliSubcommand> = await Promise.all(
    entries.map((entry) => {
      if (!isLazyDescriptor(entry)) return entry;
      if (selection === "all" || selection.has(entry.name)) {
        return entry.load();
      }
      return makeSubcommandStub(
        entry.name,
        entry.description,
        entry.shortDescription,
        entry.unlisted,
      );
    }),
  );

  return Command.make("cue", { ...sharedServerCommandFlags }).pipe(
    Command.withDescription(
      "Run Cue in this terminal and open it in your browser. To use it from your other devices, run `cue remote`.",
    ),
    Command.withHandler((flags) =>
      Effect.promise(() => import("./cli/serverCommand.ts")).pipe(
        Effect.flatMap(({ runDefaultServerCommand }) => runDefaultServerCommand(flags)),
      ),
    ),
    Command.withSubcommands(subcommands),
  );
}

export const makeCli = (options?: {
  readonly cloudEnabled?: boolean;
  readonly triage?: boolean;
  readonly args?: ReadonlyArray<string>;
}) => Effect.promise(() => buildCli(options));

export const runCliWith = (
  args: ReadonlyArray<string>,
  options?: { readonly version?: string; readonly cloudEnabled?: boolean },
) =>
  makeCli({
    args,
    ...(options?.cloudEnabled === undefined ? {} : { cloudEnabled: options.cloudEnabled }),
  }).pipe(
    Effect.flatMap((command) =>
      Command.runWith(command, { version: options?.version ?? packageJson.version })(args),
    ),
  );

/** Runs the CLI; a product entry point passes its composition, core alone otherwise. */
export function runCli(
  product: ExperimentalServerProductComposition = CORE_SERVER_PRODUCT_COMPOSITION,
) {
  // Product entries that call runCli directly get the Cue aliases too.
  applyCueEnvAliases(process.env);
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  setPullRequestAgentToolsRegistered(product.flags.pullRequestAgentTools);
  trustSystemCertificates();
  const args = process.argv.slice(2);
  // A child started over IPC (a service launcher) has no one to answer.
  const interactive =
    Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.send === undefined;
  const maybeOfferInstall = !interactive
    ? Effect.succeed(true)
    : Effect.flatMap(HostProcess.Environment, (env) =>
        env.CI || env.SUDO_USER
          ? Effect.succeed(true)
          : Effect.promise(() => import("./cli/install.ts")).pipe(
              Effect.flatMap(({ confirmCliInstall, inTerminalForeground, offerCliInstall }) =>
                offerCliInstall({
                  args,
                  interactive,
                  foreground: inTerminalForeground,
                  confirm: confirmCliInstall,
                }),
              ),
            ),
      );

  // runMain treats SIGTERM like Ctrl-C and exits 130; a supervisor stopping the server is a clean exit.
  let terminated = false;
  const onSigterm = () => {
    terminated = true;
  };
  process.on("SIGTERM", onSigterm);

  maybeOfferInstall.pipe(
    // The offer handles its own errors; even an unexpected defect must not stop the command.
    Effect.catchDefect(() => Effect.succeed(true)),
    Effect.flatMap((proceed) =>
      proceed
        ? makeCli({ args, triage: product.flags.triage }).pipe(
            Effect.flatMap((command) => Command.run(command, { version: packageJson.version })),
          )
        : Effect.sync(() => {
            process.exitCode = 130;
          }),
    ),
    Effect.scoped,
    Effect.provideService(ServerProduct, product),
    Effect.provide(layerCliRuntime),
    // runMain reports a fatal error with console.log, which corrupts `--json` output on stdout.
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
        ? Effect.void
        : Effect.logError(cause).pipe(Effect.provideService(References.LogToStderr, true)),
    ),
    NodeRuntime.runMain({
      disableErrorReporting: true,
      teardown: (exit, onExit) => {
        process.removeListener("SIGTERM", onSigterm);
        if (
          terminated &&
          isServerRunning() &&
          Exit.isFailure(exit) &&
          Cause.hasInterruptsOnly(exit.cause)
        ) {
          return onExit(0);
        }
        return Runtime.defaultTeardown(exit, onExit);
      },
    }),
  );
}
