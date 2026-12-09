import { doctorCommand } from "./cli/doctor.ts";
import { policyCommand } from "./cli/policy.ts";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Argument, Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Runtime from "effect/Runtime";
import { rebrandCliText } from "@t3tools/shared/rocc/brand";

import * as NetService from "@t3tools/shared/Net";
import packageJson from "../package.json" with { type: "json" };
import { acpMcpBridgeCommand, acpMcpCallCommand } from "./cli/acpMcpBridge.ts";
import { authCommand } from "./cli/auth.ts";
import { environmentCommand } from "./cli/environment.ts";
import { appCommand } from "./cli/app.ts";
import { browserCommand } from "./cli/browser.ts";
import { pairCommand } from "./cli/pair.ts";
import { hasCloudPublicConfig } from "./cloud/publicConfig.ts";
import { extendConnectionAttemptTimeout, keepOutboundFetchOnHttp1 } from "./outboundHttp.ts";
import { sharedServerCommandFlags } from "./cli/config.ts";
import { projectCommand } from "./cli/project.ts";
import { feedbackCommand } from "./cli/feedback.ts";
import { threadCommand } from "./cli/thread.ts";
import { workflowCommand } from "./cli/workflow.ts";
import { runDefaultServerCommand, serveCommand, startCommand } from "./cli/server.ts";
import { updateCommand } from "./cli/update.ts";
import {
  confirmCliInstall,
  inTerminalForeground,
  installCommand,
  offerCliInstall,
} from "./cli/install.ts";
import { uninstallCommand } from "./cli/uninstall.ts";
import { runServiceLauncherCli } from "./cli/serviceLauncher.ts";
import { speechWorkerCommand } from "./cli/speechWorker.ts";
import { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import { sshHelperCommand } from "./cli/sshHelper.ts";
import { serviceCommand } from "./cli/service.ts";
import { servicePreflightCommand } from "./cli/servicePreflight.ts";
import { themeCommand } from "./cli/theme.ts";
import { traceCommand } from "./cli/trace.ts";
import { triageCommand } from "./cli/triage.ts";
import { connectCommand, statusCommand, upCommand } from "./cli/up.ts";

// rocc fork: these commands download an upstream t3 release from GitHub and run it in place of
// this build, so a background service or update would silently swap the fork for upstream.
const refuseUpstreamRuntime = <Name extends string, Input, ContextInput, E, R>(
  command: Command.Command<Name, Input, ContextInput, E, R>,
  path: string,
) => {
  const message = `\`rocc ${path}\` is disabled in this fork: it downloads an upstream pingdotgg/t3code release and runs that instead of this build. Run this build with \`rocc serve\`.`;
  // Avoid writing `t3 ` here: the generated rebrand turns CLI hints like it into `rocc `.
  const disabled =
    "Disabled in this fork: it would run an upstream t3code release. Use `rocc serve`.";
  return command.pipe(
    Command.withShortDescription(disabled),
    Command.withDescription(disabled),
    Command.withHandler(() =>
      Effect.fail(new CliError.UserError({ cause: message, userMessage: message })),
    ),
  );
};

// Rebuilt from `serviceCommand` so subcommands upstream adds later carry over; the rebuild loses
// their static types, which are upstream's plus the refusal's error.
type RoccServiceCommand =
  typeof serviceCommand extends Command.Command<
    infer Name,
    infer Input,
    infer Ctx,
    infer E,
    infer R
  >
    ? Command.Command<Name, Input, Ctx, E | CliError.UserError, R>
    : never;
const roccServiceCommand = Command.make("service").pipe(
  Command.withDescription(serviceCommand.description ?? ""),
  Command.withSubcommands(
    serviceCommand.subcommands
      .flatMap(({ commands }) => commands)
      .map((command) =>
        command.name === "install" || command.name === "update"
          ? refuseUpstreamRuntime(command, `service ${command.name}`)
          : command,
      ),
  ),
) as unknown as RoccServiceCommand;

// rocc fork: --help, errors and command output share the Effect console, so one wrapper rebrands them
// (product names, and `t3 <command>` hints that the CLI installed as `rocc` answers to).
const rebrandArgs = (args: ReadonlyArray<unknown>) =>
  args.map((arg) => (typeof arg === "string" ? rebrandCliText(arg) : arg));
const withRoccConsole = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Console.consoleWith((base) =>
    Effect.provideService(
      self,
      Console.Console,
      Object.assign(Object.create(base), {
        log: (...args: ReadonlyArray<unknown>) => base.log(...rebrandArgs(args)),
        info: (...args: ReadonlyArray<unknown>) => base.info(...rebrandArgs(args)),
        warn: (...args: ReadonlyArray<unknown>) => base.warn(...rebrandArgs(args)),
        error: (...args: ReadonlyArray<unknown>) => base.error(...rebrandArgs(args)),
      }) as Console.Console,
    ),
  );

// runMain logs an unhandled failure after the rebranding console is gone; log it inside instead.
const reportFailure = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.tapCause(self, (cause) =>
    Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
      ? Effect.void
      : Effect.logError(cause),
  );

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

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

export const makeCli = ({ cloudEnabled = hasCloudPublicConfig } = {}) =>
  Command.make("t3", { ...sharedServerCommandFlags }).pipe(
    Command.withDescription(
      "Run T3 Code in this terminal and open it in your browser. To use it from your other devices, run `t3 up`.",
    ),
    Command.withHandler(runDefaultServerCommand),
    Command.withSubcommands([
      Command.make("help").pipe(
        Command.withDescription("Show command help."),
        Command.withHandler(() =>
          Effect.fail(new CliError.ShowHelp({ commandPath: ["t3"], errors: [] })),
        ),
      ),
      acpMcpBridgeCommand,
      acpMcpCallCommand,
      startCommand,
      serveCommand,
      appCommand,
      pairCommand,
      authCommand,
      environmentCommand,
      browserCommand,
      projectCommand,
      threadCommand,
      feedbackCommand,
      workflowCommand,
      refuseUpstreamRuntime(upCommand, "up"),
      statusCommand,
      roccServiceCommand,
      refuseUpstreamRuntime(updateCommand, "update"),
      installCommand,
      uninstallCommand,
      // bin.ts runs the bare service invocation; this keeps flags and help working like other commands.
      Command.make("__service-launcher").pipe(
        Command.unlisted,
        // The launcher owns shutdown until its child exits; `runMain` would interrupt that shutdown.
        Command.withHandler(() => Effect.sync(() => void runServiceLauncherCli())),
      ),
      claudeHistoryCommand,
      speechWorkerCommand,
      sshHelperCommand,

      servicePreflightCommand,
      themeCommand,
      traceCommand,
      doctorCommand,
      policyCommand,
      triageCommand,
      cloudEnabled ? connectCommand : connectUnavailableCommand,
    ]),
  );

export const cli = makeCli();

export function runCli() {
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  offerCliInstall({
    args: process.argv.slice(2),
    // A child started over IPC (a service launcher) has no one to answer.
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.send === undefined,
    foreground: inTerminalForeground,
    confirm: confirmCliInstall,
  }).pipe(
    // The offer handles its own errors; even an unexpected defect must not stop the command.
    Effect.catchDefect(() => Effect.succeed(true)),
    Effect.flatMap((proceed) =>
      proceed
        ? Command.run(cli, { version: packageJson.version })
        : Effect.sync(() => {
            process.exitCode = 130;
          }),
    ),
    Effect.scoped,
    Effect.provide(layerCliRuntime),
    reportFailure,
    withRoccConsole,
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
