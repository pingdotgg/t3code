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

import packageJson from "../package.json" with { type: "json" };
import type { acpMcpBridgeCommand, acpMcpCallCommand } from "./cli/acpMcpBridge.ts";
import type { appCommand } from "./cli/app.ts";
import type { authCommand } from "./cli/auth.ts";
import type { browserCommand } from "./cli/browser.ts";
import type { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import type { mcpCommand } from "./cli/connect.ts";
import type { doctorCommand } from "./cli/doctor.ts";
import type { environmentCommand } from "./cli/environment.ts";
import type { importSessionCommand } from "./cli/importSession.ts";
import type { cleanCommand } from "./cli/clean.ts";
import type { autofixCommand } from "./cli/autofix.ts";
import type { fallbackCommand } from "./cli/fallback.ts";
import type { migrateCommand } from "./cli/migrate.ts";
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
import type { swarmCommand } from "./cli/swarm.ts";
import type { usageCommand } from "./cli/usage.ts";
import type { workflowCommand } from "./cli/workflow.ts";
import type { worktreeCommand } from "./cli/worktree.ts";
import { isServerRunning } from "./cli/serverStop.ts";
import { hasCloudPublicConfig } from "./cloud/hasCloudPublicConfig.ts";
import {
  extendConnectionAttemptTimeout,
  keepOutboundFetchOnHttp1,
  trustSystemCertificates,
} from "./outboundHttp.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const connectPublicConfigMissingMessage =
  "T3 Connect commands are unavailable: this build is missing T3 Connect public configuration.";

class ConnectPublicConfigMissingError extends CliError.UserError {
  override get message() {
    return connectPublicConfigMissingMessage;
  }
}

const connectUnavailableCommand = Command.make("connect", {
  command: Argument.String("command").pipe(Argument.variadic),
}).pipe(
  Command.withDescription("T3 Connect is unavailable in builds without public configuration."),
  Command.unlisted,
  Command.withHandler(() =>
    Effect.fail(
      new CliError.ShowHelp({
        commandPath: ["t3", "connect"],
        errors: [new ConnectPublicConfigMissingError({ cause: connectPublicConfigMissingMessage })],
      }),
    ),
  ),
);

const helpCommand = Command.make("help").pipe(
  Command.withDescription("Show command help."),
  Command.withHandler(() =>
    Effect.fail(new CliError.ShowHelp({ commandPath: ["t3"], errors: [] })),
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
  | typeof worktreeCommand
  | typeof threadCommand
  | typeof importSessionCommand
  | typeof cleanCommand
  | typeof autofixCommand
  | typeof fallbackCommand
  | typeof migrateCommand
  | typeof feedbackCommand
  | typeof swarmCommand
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
): ReadonlyArray<CliSubcommand | LazySubcommandDescriptor> {
  return [
    helpCommand,
    {
      name: "acp-mcp-bridge",
      description: "Bridge T3 Code's MCP endpoint to stdio for ACP agents.",
      unlisted: true,
      load: () => import("./cli/acpMcpBridge.ts").then((m) => m.acpMcpBridgeCommand),
    },
    {
      name: "acp-mcp-call",
      description: "Call one T3 Code MCP tool from an ACP agent terminal.",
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
      shortDescription: "Run T3 Code in this terminal, with no browser.",
      description:
        "Run T3 Code in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `t3 pair`. To set up access from your other devices, run `t3 up`.",
      load: () => import("./cli/serverCommand.ts").then((m) => m.serveCommand),
    },
    {
      name: "app",
      description: "Open a project in the running T3 Code desktop app.",
      load: () => import("./cli/app.ts").then((m) => m.appCommand),
    },
    {
      name: "pair",
      description:
        "Pair a device with a running T3 Code server by QR code, or check readiness with --check.",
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
        "Name this environment, or link other T3 Code environments so agents here can work there.",
      load: () => import("./cli/environment.ts").then((m) => m.environmentCommand),
    },
    {
      name: "mcp",
      description: "Connect outside agents to this environment over MCP.",
      load: () => import("./cli/connect.ts").then((m) => m.mcpCommand),
    },
    {
      name: "browser",
      description: "Open pages in T3's browser and set it up on this host.",
      load: () => import("./cli/browser.ts").then((m) => m.browserCommand),
    },
    {
      name: "project",
      description: "List and manage projects.",
      load: () => import("./cli/project.ts").then((m) => m.projectCommand),
    },
    {
      name: "worktree",
      description: "List a project's Git worktrees or remove a checkout while keeping its branch.",
      load: () => import("./cli/worktree.ts").then((m) => m.worktreeCommand),
    },
    {
      name: "thread",
      description: "Start, message, and read threads on the running server.",
      load: () => import("./cli/thread.ts").then((m) => m.threadCommand),
    },
    {
      name: "swarm",
      description: "Review, approve and control parallel agent swarms on the running server.",
      load: () => import("./cli/swarm.ts").then((m) => m.swarmCommand),
    },
    {
      name: "usage",
      description: "Read usage and subscription limits as JSON from the running local server.",
      load: () => import("./cli/usage.ts").then((m) => m.usageCommand),
    },
    {
      name: "import-session",
      description: "List or import terminal sessions from Claude Code, Codex or OpenCode.",
      load: () => import("./cli/importSession.ts").then((m) => m.importSessionCommand),
    },
    {
      name: "clean",
      description: "Inspect and clean project artifacts, host caches, simulators and Docker.",
      load: () => import("./cli/clean.ts").then((m) => m.cleanCommand),
    },
    {
      name: "autofix",
      description: "Manage issue auto-fix rules and runs.",
      load: () => import("./cli/autofix.ts").then((m) => m.autofixCommand),
    },
    {
      name: "fallback",
      description:
        "Configure provider fallback order, quota thresholds, reset credits, and per-device overrides.",
      load: () => import("./cli/fallback.ts").then((m) => m.fallbackCommand),
    },
    {
      name: "migrate",
      description:
        "Migrate between T3 Code and AK Code or move the shared data directory to another drive.",
      load: () => import("./cli/migrate.ts").then((m) => m.migrateCommand),
    },
    {
      name: "feedback",
      description:
        "Send feedback about T3 Code to the T3 team. Set Agent feedback to Automatic in Settings > Maintenance to send from the CLI. To review a report first, ask your agent in a thread.",
      load: () => import("./cli/feedback.ts").then((m) => m.feedbackCommand),
    },
    {
      name: "workflow",
      description: "Start, inspect and steer durable workflow runs on the running server.",
      load: () => import("./cli/workflow.ts").then((m) => m.workflowCommand),
    },
    {
      name: "up",
      shortDescription: "Set up remote access and the T3 Code background service.",
      description:
        "Set up remote access and the T3 Code background service. Access flags skip the question, and routes not named keep their settings. Without a terminal, a needed restart runs without asking and stops running agent turns.",
      load: () => import("./cli/up.ts").then((m) => m.upCommand),
    },
    {
      name: "status",
      description: "Show service setup and remote access settings.",
      load: () => import("./cli/up.ts").then((m) => m.statusCommand),
    },
    {
      name: "service",
      description: "Manage the T3 Code background service.",
      load: () => import("./cli/service.ts").then((m) => m.serviceCommand),
    },
    {
      name: "update",
      description:
        "Download a newer t3 and switch this machine to it, including the background service when one is installed.",
      load: () => import("./cli/update.ts").then((m) => m.updateCommand),
    },
    {
      name: "install",
      description: "Install this version as the `t3` command.",
      load: () => import("./cli/install.ts").then((m) => m.installCommand),
    },
    {
      name: "uninstall",
      description:
        "Remove t3 from this machine: the background service, the launcher, and every downloaded version. Your projects and threads are kept.",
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
      name: "trace",
      description: "Inspect the local server trace file.",
      load: () => import("./cli/trace.ts").then((m) => m.traceCommand),
    },
    {
      name: "doctor",
      description:
        "Inspect this T3 Code data directory and repair it. Pauses and restarts the background service as needed.",
      load: () => import("./cli/doctor.ts").then((m) => m.doctorCommand),
    },
    {
      name: "policy",
      description: "Inspect the administrator's managed policy.",
      load: () => import("./cli/policy.ts").then((m) => m.policyCommand),
    },
    {
      name: "triage",
      description:
        "Investigate a T3 Code problem on this machine with Claude Code, Codex, or Antigravity, and help file a good issue.",
      load: () => import("./cli/triage.ts").then((m) => m.triageCommand),
    },
    cloudEnabled
      ? {
          name: "connect",
          description:
            "Set up T3 Connect for this machine. Same as `t3 up --connect`. With --for, ask a signed-in device to add it instead of signing in here.",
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
  args,
}: {
  readonly cloudEnabled?: boolean;
  readonly args?: ReadonlyArray<string>;
} = {}) {
  const entries = makeSubcommandEntries(cloudEnabled);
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

  return Command.make("t3", { ...sharedServerCommandFlags }).pipe(
    Command.withDescription(
      "Run T3 Code in this terminal and open it in your browser. To use it from your other devices, run `t3 up`.",
    ),
    Command.withHandler((flags) =>
      Effect.promise(() => import("./cli/serverCommand.ts")).pipe(
        Effect.flatMap(({ runDefaultServerCommand }) => runDefaultServerCommand(flags)),
      ),
    ),
    Command.withSubcommands(subcommands),
    // Scripts read a command's result from stdout. runServerCommand switches this back.
    Command.provideSync(References.LogToStderr, true),
  );
}

export const makeCli = (options?: {
  readonly cloudEnabled?: boolean;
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

export function runCli() {
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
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
        ? makeCli({ args }).pipe(
            Effect.flatMap((command) => Command.run(command, { version: packageJson.version })),
          )
        : Effect.sync(() => {
            process.exitCode = 130;
          }),
    ),
    Effect.scoped,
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
