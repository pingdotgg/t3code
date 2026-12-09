import { TextGenerationError } from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import {
  decodeJsonReply,
  fromRunner,
  investigationUnsupported,
  type Request,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Schema from "effect/Schema";

import type { GitHubCopilotSettings } from "../settings.ts";
import {
  copilotLaunchCommand,
  makeCopilotSdkClient,
  DEFAULT_UTILITY_TIMEOUT_MS,
} from "./copilotSdkClient.ts";

const PROVIDER = "GitHub Copilot";
const TIMEOUT_MS = 180_000;
// The reply timeout does not cover startup, so a stalled CLI handshake needs its own limit.
const STARTUP_TIMEOUT_MS = 30_000;

export function makeGitHubCopilotTextGeneration(input: {
  readonly settings: GitHubCopilotSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly makeClient?: typeof makeCopilotSdkClient;
}): ProviderTextGeneration {
  const makeClient = input.makeClient ?? makeCopilotSdkClient;
  const run = Effect.fnUntraced(function* <S extends Schema.Top>(request: Request<S>) {
    // The read-only rules are written for bash; Copilot's Windows shell is PowerShell.
    if (request.investigate !== undefined && (yield* HostProcess.Platform) === "win32") {
      return yield* investigationUnsupported(request.operation, PROVIDER);
    }
    const binary = input.settings.binaryPath || "copilot";
    const command = yield* resolveCommandPath(binary, { env: input.environment }).pipe(
      Effect.provideService(FileSystem.FileSystem, input.fileSystem),
      Effect.provideService(Path.Path, input.path),
    );
    if (command === null) {
      return yield* new TextGenerationError({
        operation: request.operation,
        detail: `${PROVIDER} CLI (${binary}) is not installed or not on PATH.`,
      });
    }
    const client = makeClient({
      command: yield* copilotLaunchCommand(command),
      args: [],
      env: input.environment,
    });
    const timeoutMs = request.investigate?.timeoutMs ?? TIMEOUT_MS;
    // Off unless the user turns it on: the free model adds a wait when it is slow or unusable.
    const utilityTimeoutMs =
      request.operation === "generateThreadTitle" && input.settings.freeThreadTitles
        ? input.settings.freeThreadTitleTimeout === ""
          ? DEFAULT_UTILITY_TIMEOUT_MS
          : Number(input.settings.freeThreadTitleTimeout) * 1000
        : undefined;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<S["DecodingServices"]>());
    const reply = yield* Effect.tryPromise({
      try: () =>
        client.generateText({
          cwd: request.cwd,
          model: request.modelSelection.model,
          prompt: request.prompt,
          timeoutMs,
          investigate: request.investigate !== undefined,
          skipInstructions: request.operation === "generateThreadTitle",
          // GitHub serves session naming from free utility models, so a title usually costs no quota.
          ...(utilityTimeoutMs !== undefined
            ? {
                utilityTimeoutMs,
                utility: (reply: string) =>
                  runPromise(Effect.isSuccess(decodeJsonReply(request, PROVIDER, reply))),
              }
            : {}),
        }),
      catch: (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${PROVIDER} could not generate text.`,
          cause,
        }),
    }).pipe(
      // The SDK cannot cancel a pending call, so an abandoned one has to end the CLI itself.
      Effect.onInterrupt(() =>
        Effect.tryPromise({
          try: () => client.forceStop(),
          catch: (cause) =>
            new TextGenerationError({
              operation: request.operation,
              detail: `${PROVIDER} could not be stopped.`,
              cause,
            }),
        }).pipe(Effect.ignore),
      ),
      Effect.timeoutOrElse({
        // The free model's wait comes on top, so the selected model keeps its full reply time.
        duration: timeoutMs + STARTUP_TIMEOUT_MS + (utilityTimeoutMs ?? 0),
        orElse: () =>
          Effect.fail(
            new TextGenerationError({
              operation: request.operation,
              detail: `${PROVIDER} did not respond in time.`,
            }),
          ),
      }),
    );
    return yield* decodeJsonReply(request, PROVIDER, reply);
  });
  return fromRunner("GitHubCopilotTextGeneration", run);
}
