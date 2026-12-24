import * as SshAuth from "@t3tools/ssh/auth";
import { resolveSshTarget } from "@t3tools/ssh/command";
import { discoverSshHosts } from "@t3tools/ssh/config";
import { SshPasswordPromptError } from "@t3tools/ssh/errors";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";
import type {
  DesktopSshEnvironment,
  DesktopSshEnvironmentLayerOptions,
  DesktopSshEnvironmentRuntimeServices,
} from "./DesktopSshEnvironment.ts";

function unexpectedPasswordPromptError(error: never): never {
  throw new Error(`Unhandled desktop SSH password prompt error: ${String(error)}`);
}

function toSshPasswordPromptError(
  cause: DesktopSshPasswordPrompts.DesktopSshPasswordPromptRequestError,
): SshPasswordPromptError {
  let message: string;
  switch (cause._tag) {
    case "DesktopSshPromptRequestIdGenerationError":
      message = "Secure randomness is unavailable.";
      break;
    case "DesktopSshPromptWindowUnavailableError":
    case "DesktopSshPromptPresentationError":
      message = "T3 Code window is not available for SSH authentication.";
      break;
    case "DesktopSshPromptTimedOutError":
      message = `SSH authentication timed out for ${cause.destination}.`;
      break;
    case "DesktopSshPromptCancelledError":
      message = `SSH authentication cancelled for ${cause.destination}.`;
      break;
    case "DesktopSshPromptWindowClosedError":
      message = "SSH authentication was cancelled because the app window closed.";
      break;
    case "DesktopSshPromptServiceStoppedError":
      message = "SSH password prompt service stopped.";
      break;
    default:
      return unexpectedPasswordPromptError(cause);
  }
  return new SshPasswordPromptError({ message, cause });
}

const makePasswordPrompt = (
  prompts: DesktopSshPasswordPrompts.DesktopSshPasswordPrompts["Service"],
): SshAuth.SshPasswordPrompt["Service"] => ({
  isAvailable: true,
  request: (request: SshAuth.SshPasswordRequest) =>
    prompts.request(request).pipe(Effect.mapError(toSshPasswordPromptError)),
});

export const makeDesktopSshEnvironmentRuntime = Effect.gen(function* () {
  const manager = yield* SshTunnel.SshEnvironmentManager;
  const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
  const runtimeContext = yield* Effect.context<DesktopSshEnvironmentRuntimeServices>();
  const passwordPrompt = SshAuth.SshPasswordPrompt.of(makePasswordPrompt(prompts));
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  yield* powerMonitor.onSimpleEvent("resume", () => {
    runSync(manager.markTunnelsUnverified);
  });

  return {
    discoverHosts: Effect.fn("desktop.ssh.discoverHosts")(function* (input) {
      return yield* discoverSshHosts(input ?? {});
    }, Effect.provide(runtimeContext)),
    resolveHost: Effect.fn("desktop.ssh.resolveHost")(function* (alias) {
      return yield* resolveSshTarget(alias.trim());
    }, Effect.provide(runtimeContext)),
    ensureEnvironment: Effect.fn("desktop.ssh.ensureEnvironment")(
      function* (target, ensureOptions) {
        return yield* manager.ensureEnvironment(target, ensureOptions);
      },
      Effect.provideService(SshAuth.SshPasswordPrompt, passwordPrompt),
      Effect.provide(runtimeContext),
    ),
    finishTunnelClaim: manager.finishTunnelClaim,
    disconnectEnvironment: Effect.fn("desktop.ssh.disconnectEnvironment")(
      function* (target) {
        return yield* manager.disconnectEnvironment(target);
      },
      Effect.provideService(SshAuth.SshPasswordPrompt, passwordPrompt),
      Effect.provide(runtimeContext),
    ),
    closeAllTunnels: manager.closeAllTunnels,
  } satisfies DesktopSshEnvironment["Service"];
});

export const buildDesktopSshEnvironmentRuntime: (
  options: DesktopSshEnvironmentLayerOptions,
) => Effect.Effect<
  DesktopSshEnvironment["Service"],
  never,
  | DesktopSshEnvironmentRuntimeServices
  | DesktopSshPasswordPrompts.DesktopSshPasswordPrompts
  | ElectronPowerMonitor.ElectronPowerMonitor
  | Scope.Scope
> = Effect.fn("DesktopSshEnvironment.buildRuntime")(function* (
  options: DesktopSshEnvironmentLayerOptions,
) {
  // Build into the outer application Scope so closeAllTunnels runs on app quit, not on return.
  const managerContext = yield* Layer.build(
    SshTunnel.SshEnvironmentManager.layer({
      ...(options.resolveCliRunner === undefined
        ? {}
        : { resolveCliRunner: options.resolveCliRunner }),
      ...(options.resolveLauncherId === undefined
        ? {}
        : { resolveLauncherId: options.resolveLauncherId }),
    }),
  );
  return yield* makeDesktopSshEnvironmentRuntime.pipe(Effect.provide(managerContext));
});
