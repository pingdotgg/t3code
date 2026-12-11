// @effect-diagnostics nodeBuiltinImport:off -- `node:os` locates the temp directory for throwaway probe sessions.
import * as NodeOS from "node:os";

import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import type { KiroSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";

const USAGE_PROBE_TIMEOUT = "30 seconds";
const DELETE_SESSION_TIMEOUT = "10 seconds";
const KIRO_USAGE_URL = "https://app.kiro.dev/account/usage";

const KiroUsageStreamLine = Schema.Struct({
  type: Schema.String,
  data: Schema.optional(
    Schema.Struct({
      sessionId: Schema.optional(Schema.String),
      status: Schema.optional(Schema.String),
      finalText: Schema.optional(Schema.String),
    }),
  ),
});
const decodeKiroUsageStreamLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(KiroUsageStreamLine),
);

export interface KiroUsageStreamResult {
  readonly sessionId?: string | undefined;
  readonly finalText?: string | undefined;
  readonly sawRunFinished: boolean;
}

/**
 * Reads the stream-json lines of `kiro-cli chat /usage`. Only a `runFinished`
 * with status "success" carries the usage text; every other line is noise the
 * parse ignores apart from the session id, which the cleanup needs.
 */
export function parseKiroUsageStream(stdout: string): KiroUsageStreamResult {
  let sessionId: string | undefined;
  let finalText: string | undefined;
  let sawRunFinished = false;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeKiroUsageStreamLine(trimmed));
    if (decoded === undefined) continue;
    sessionId = decoded.data?.sessionId ?? sessionId;
    if (decoded.type !== "runFinished") continue;
    sawRunFinished = true;
    if (decoded.data?.status === "success" && decoded.data.finalText !== undefined) {
      finalText = decoded.data.finalText;
    }
  }
  return { sessionId, finalText, sawRunFinished };
}

/** Parses the credit line of Kiro's `/usage` answer. */
export function kiroUsageTextToLimits(text: string, checkedAt: string): ServerProviderUsageLimits {
  const credits = text.match(/Credits \(([\d.,]+) of ([\d.,]+) covered in plan\)(?:, ([\d.]+)%)?/);
  if (credits === null) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Kiro did not return usable credit information.",
    });
  }
  const used = Number(credits[1]!.replaceAll(",", ""));
  const limit = Number(credits[2]!.replaceAll(",", ""));
  const advertisedPercent = credits[3] === undefined ? undefined : Number(credits[3]);
  // Ratio math earns float noise far below display precision; three decimals is plenty.
  const usedPercent = clampPercent(
    Math.round((limit > 0 ? (used / limit) * 100 : (advertisedPercent ?? 0)) * 1000) / 1000,
  );
  const resets = text.match(/resets on (\d{4}-\d{2}-\d{2})/);
  const resetsAt = resets === null ? undefined : `${resets[1]}T00:00:00.000Z`;
  return {
    ...makeUsageLimits({
      checkedAt,
      windows: [
        {
          id: "credits",
          kind: "monthly",
          label: "Credits",
          usedPercent,
          ...(resetsAt === undefined ? {} : { resetsAt }),
        },
      ],
    }),
    externalUsage: { label: "Manage plan", url: KIRO_USAGE_URL },
  };
}

/** Folds a finished probe stream into limits; anything but a successful answer is a failed probe. */
function kiroUsageStreamToLimits(
  stream: KiroUsageStreamResult,
  checkedAt: string,
): ServerProviderUsageLimits {
  if (stream.finalText === undefined) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Kiro did not report its usage.",
    });
  }
  return kiroUsageTextToLimits(stream.finalText, checkedAt);
}

const spawnKiroUsageCommand = Effect.fn("readKiroUsageLimits.spawn")(function* (
  settings: KiroSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const command = settings.binaryPath || "kiro-cli";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
      cwd,
    }),
  );
});

/**
 * Asks the Kiro CLI for its plan usage through a throwaway `/usage` session
 * running in a dedicated temp directory, so the session is never attached to a
 * user project. Every run saves a session under `~/.kiro/sessions/cli`, so the
 * read always finishes by deleting that session again.
 */
export const readKiroUsageLimits = Effect.fn("readKiroUsageLimits")(function* (
  settings: KiroSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ServerProviderUsageLimits,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = path.join(NodeOS.tmpdir(), "t3code-kiro-usage");
  const sessionIdRef = yield* Ref.make<string | undefined>(undefined);

  const deleteSession = Ref.get(sessionIdRef).pipe(
    Effect.flatMap((sessionId) =>
      sessionId === undefined
        ? Effect.void
        : spawnKiroUsageCommand(
            settings,
            ["chat", "--delete-session", sessionId],
            environment,
            cwd,
          ).pipe(Effect.timeoutOption(DELETE_SESSION_TIMEOUT), Effect.asVoid),
    ),
    Effect.ignore,
  );

  const probe = Effect.gen(function* () {
    yield* fileSystem.makeDirectory(cwd, { recursive: true });
    const output = yield* spawnKiroUsageCommand(
      settings,
      ["chat", "--no-interactive", "--output-format", "stream-json", "/usage"],
      environment,
      cwd,
    );
    const stream = parseKiroUsageStream(output.stdout);
    if (stream.sessionId !== undefined) {
      yield* Ref.set(sessionIdRef, stream.sessionId);
    }
    return kiroUsageStreamToLimits(stream, checkedAt);
  });

  return yield* probe.pipe(
    Effect.ensuring(deleteSession),
    Effect.timeout(USAGE_PROBE_TIMEOUT),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Kiro could not read usage limits.",
      }),
    ),
  );
});
