// @effect-diagnostics nodeBuiltinImport:off
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  DEFAULT_TIMEOUT_MS,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  decodeJsonReply,
  fromRunner,
  withoutInvestigation,
  type Runner,
} from "@t3tools/provider-core/server/textGenerationOperations";
import {
  limitSection,
  normalizeCliError,
  toJsonSchemaObject,
} from "@t3tools/provider-core/server/textGenerationUtils";
import { WorkBuddySettings } from "../settings.ts";
import { WORKBUDDY_DRIVER_KIND, resolveWorkBuddyExecutable } from "./status.ts";

const TEXT_GENERATION_MAX_PROMPT_CHARS = 32_000;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isTextGenerationError = Schema.is(TextGenerationError);

export const makeWorkBuddyTextGeneration = Effect.fn("makeWorkBuddyTextGeneration")(
  function* (input: {
    readonly settings: WorkBuddySettings;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const runner: Runner = withoutInvestigation(
      "WorkBuddy",
      Effect.fn("WorkBuddyTextGeneration.run")(function* (request) {
        const homeDir = yield* HostProcess.HomeDirectory;
        const timeoutMs = Math.max(
          resolveProviderProbeTimeoutMs(
            WORKBUDDY_DRIVER_KIND,
            DEFAULT_TIMEOUT_MS,
            input.environment,
          ),
          30_000,
        );
        const { command, prefixArgs } = resolveWorkBuddyExecutable(input.settings, homeDir);
        const model = request.modelSelection.model.trim();
        const jsonSchema = yield* encodeJson(toJsonSchemaObject(request.outputSchema)).pipe(
          Effect.mapError(
            (cause) =>
              new TextGenerationError({
                operation: request.operation,
                detail: "Invalid output schema.",
                cause,
              }),
          ),
        );
        const prompt = limitSection(
          `${request.prompt}\n\nReturn only a JSON object matching this schema, with no markdown fences. Do not use tools or ask questions.\n${jsonSchema}`,
          TEXT_GENERATION_MAX_PROMPT_CHARS,
        );

        const args: Array<string> = [
          ...prefixArgs,
          "-p",
          prompt,
          "--output-format",
          "json",
          "--no-session-persistence",
          "--permission-mode",
          "dontAsk",
          ...(model.length > 0 && model !== "default" ? ["--model", model] : []),
        ];

        const collectedResult = yield* Effect.gen(function* () {
          const spawnCommand = yield* resolveSpawnCommand(command, args, {
            env: input.environment,
          });
          return yield* spawnAndCollect(
            command,
            ChildProcess.make(spawnCommand.command, spawnCommand.args, {
              cwd: request.cwd,
              env: input.environment,
              stdin: "ignore",
              shell: spawnCommand.shell,
            }),
            { maxStdoutBytes: 512 * 1024 },
          );
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.timeoutOption(timeoutMs),
          Effect.result,
        );

        if (Result.isFailure(collectedResult)) {
          return yield* normalizeCliError(
            "codebuddy",
            request.operation,
            collectedResult.failure,
            "WorkBuddy text generation failed.",
          );
        }

        if (Option.isNone(collectedResult.success)) {
          return yield* new TextGenerationError({
            operation: request.operation,
            detail: "WorkBuddy text generation timed out.",
          });
        }

        const collected = collectedResult.success.value;
        if (collected.code !== 0) {
          return yield* new TextGenerationError({
            operation: request.operation,
            detail:
              collected.stderr.trim() ||
              `WorkBuddy exited with status ${collected.code} during ${request.operation}.`,
          });
        }

        const rawOutput = collected.stdout.trim();
        let textResult = rawOutput;
        const parsed = Option.getOrUndefined(decodeJsonUnknown(rawOutput));
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "result" in parsed &&
          typeof (parsed as { readonly result?: unknown }).result === "string"
        ) {
          textResult = (parsed as { readonly result: string }).result;
        }

        return yield* decodeJsonReply(request, "WorkBuddy", textResult).pipe(
          Effect.mapError((cause) =>
            isTextGenerationError(cause)
              ? cause
              : new TextGenerationError({
                  operation: request.operation,
                  detail: "WorkBuddy returned invalid structured output.",
                  cause,
                }),
          ),
        );
      }),
    );

    return fromRunner("workbuddy", runner);
  },
);
