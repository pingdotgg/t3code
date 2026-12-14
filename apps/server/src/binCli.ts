import { doctorCommand } from "./cli/doctor.ts";
import { policyCommand } from "./cli/policy.ts";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import { Argument, Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { setPullRequestAgentToolsRegistered } from "@t3tools/provider-core/server/pullRequestAgentTools";
import * as NetService from "@t3tools/shared/Net";
import { applyCueEnvAliases } from "@t3tools/shared/cueEnv";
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
import { cutoverV1Command } from "./cli/cutover.ts";
import { feedbackCommand } from "./cli/feedback.ts";
import { tasksCommand } from "./cli/tasks.ts";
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
import {
  CORE_SERVER_PRODUCT_COMPOSITION,
  ServerProduct,
  type ExperimentalServerProductComposition,
} from "./product/ServerProduct.ts";
import { connectCommand, statusCommand, upCommand } from "./cli/up.ts";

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

export const makeCli = ({ cloudEnabled = hasCloudPublicConfig, triage = true } = {}) =>
  Command.make("cue", { ...sharedServerCommandFlags }).pipe(
    Command.withDescription(
      "Run Cue in this terminal and open it in your browser. To use it from your other devices, run `cue remote`.",
    ),
    Command.withHandler(runDefaultServerCommand),
    Command.withSubcommands([
      Command.make("help").pipe(
        Command.withDescription("Show command help."),
        Command.withHandler(() =>
          Effect.fail(new CliError.ShowHelp({ commandPath: ["cue"], errors: [] })),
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
      upCommand,
      statusCommand,
      serviceCommand,
      updateCommand,
      // Cue: `install` links upstream's npm `t3`; the desktop app installs `cue` instead.
      installCommand.pipe(Command.unlisted),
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
      cutoverV1Command,
      tasksCommand,
      traceCommand,
      doctorCommand,
      policyCommand,
      // Triage files reports upstream; a product that hides it keeps the command off the help.
      triage ? triageCommand : triageCommand.pipe(Command.unlisted),
      cloudEnabled ? connectCommand : connectUnavailableCommand,
    ]),
  );

export const cli = makeCli();

/** Runs the CLI; a product entry point passes its composition, core alone otherwise. */
export function runCli(
  product: ExperimentalServerProductComposition = CORE_SERVER_PRODUCT_COMPOSITION,
) {
  // Product entries that call runCli directly get the Cue aliases too.
  applyCueEnvAliases(process.env);
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  setPullRequestAgentToolsRegistered(product.flags.pullRequestAgentTools);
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
        ? Command.run(makeCli({ triage: product.flags.triage }), { version: packageJson.version })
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
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
