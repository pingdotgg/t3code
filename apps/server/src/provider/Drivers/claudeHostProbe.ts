/**
 * The Claude driver's view of a login on a host that runs many Claude accounts: a setup-token login
 * spends a turn on the usage windows `get_usage` cannot read, a slow SDK probe falls back to
 * `claude auth status`, and a login that cannot read its profile takes the account email the host named.
 *
 * @module provider/Drivers/claudeHostProbe
 */
import type { ClaudeSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { ChildProcessSpawner } from "effect/process";

import { type ClaudeAuthStatusProbe, orClaudeAuthStatus } from "../claudeColdProbe.ts";
import {
  type ClaudeCapabilitiesProbe,
  runClaudeCommand,
  withClaudeProbeSlot,
} from "../ClaudeProvider.ts";
import { makeClaudeUsageTurnReader, resolveClaudeProbeUsage } from "../claudeSetupTokenUsage.ts";
import { resolveClaudeSdkExecutablePath } from "./ClaudeExecutable.ts";
import { makeClaudeEnvironment } from "./ClaudeHome.ts";

export type ClaudeCapabilities = ClaudeCapabilitiesProbe;

export const makeClaudeHostProbe = Effect.fn("makeClaudeHostProbe")(function* (
  settings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string | undefined,
) {
  const usageTurnReader = yield* makeClaudeUsageTurnReader;
  // A full Claude turn is as heavy as a probe. The reader's TTL check runs once the slot is held.
  const readUsageTurn: typeof usageTurnReader = (turn) =>
    withClaudeProbeSlot(usageTurnReader(turn));
  const services = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();
  const accountEmail = settings.accountEmail || undefined;

  return {
    /** Runs after a fresh SDK probe; the result is what the capabilities cache keeps. */
    withSetupTokenUsage: Effect.fn("makeClaudeHostProbe.withSetupTokenUsage")(
      function* (probe: ClaudeCapabilities) {
        const claudeEnvironment = yield* makeClaudeEnvironment(settings, environment);
        const executablePath = yield* resolveClaudeSdkExecutablePath(
          settings.binaryPath,
          claudeEnvironment,
        );
        const usage = yield* resolveClaudeProbeUsage({
          usage: probe.usage,
          tokenSource: probe.tokenSource,
          turn: { executablePath, environment: claudeEnvironment, cwd },
          readUsageTurn,
        });
        const { usage: _probedUsage, ...probed } = probe;
        return usage ? { ...probed, usage } : probed;
      },
      (effect): Effect.Effect<ClaudeCapabilities> => effect.pipe(Effect.provide(services)),
    ),
    /** The capabilities the status check reads; a failed probe asks `claude auth status`. */
    readCapabilities: <E>(
      capabilities: Effect.Effect<ClaudeCapabilities, E>,
    ): Effect.Effect<ClaudeCapabilities | ClaudeAuthStatusProbe, E> =>
      capabilities.pipe(
        Effect.catch((error) =>
          // The slot wraps the command's own timeout, so a wait for it never counts against that.
          withClaudeProbeSlot(
            orClaudeAuthStatus(runClaudeCommand(settings, ["auth", "status"], environment))(
              undefined,
            ),
          ).pipe(
            Effect.filterOrFail(
              (status) => !(status === undefined),
              (_status) => error,
            ),
          ),
        ),
        Effect.map((probe) =>
          probe.email !== undefined || accountEmail === undefined
            ? probe
            : { ...probe, email: accountEmail },
        ),
        Effect.provide(services),
      ),
  };
});
