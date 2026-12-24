import { TextGenerationError } from "@t3tools/contracts/git";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import type { CopilotSettings } from "../settings.ts";
import { copilotImages } from "./images.ts";
import { copilotAutoTier, copilotInference, copilotModel } from "./models.ts";
import {
  copilotCall,
  copilotFailureMessage,
  CopilotSdk,
  type CopilotSessionOptions,
} from "./sdk.ts";

const TIMEOUT = "3 minutes";

const isTextGenerationError = Schema.is(TextGenerationError);

// Naming and summary helpers need only the prompt: no tools, and nothing from the user's setup.
const ISOLATED: CopilotSessionOptions = {
  enableConfigDiscovery: false,
  tools: { availableTools: [] },
  mcp: { disabledServers: ["github-mcp-server"] },
  skills: { enabled: false },
  hooks: { enableRepositoryHooks: false },
  instructions: { skipCustomInstructions: true },
  state: {
    memory: { enabled: false },
    infiniteSessions: { enabled: false },
    skipEmbeddingRetrieval: true,
    enableCrossSessionStore: false,
  },
  systemMessage: {
    mode: "replace",
    content:
      "You write short pieces of text for a coding app. Reply with only what the request asks for.",
  },
};

export const makeCopilotTextGeneration = Effect.fn("makeCopilotTextGeneration")(function* (
  settings: CopilotSettings,
  environment: NodeJS.ProcessEnv,
) {
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sdk = yield* CopilotSdk;
  const agentScope = yield* AgentScope;

  const run: TextGenerationOperations.Runner = Effect.fn("CopilotTextGeneration.run")(
    function* (request) {
      const { operation, modelSelection } = request;
      const attachments = yield* copilotImages({
        attachments: request.attachments ?? [],
        resolveAttachmentPath: host.resolveAttachmentPath,
        fileSystem,
        unreadable: (id, cause) =>
          new TextGenerationError({
            operation,
            detail: `Failed to read attachment '${id}'.`,
            ...(cause === undefined ? {} : { cause }),
          }),
      });
      const client = yield* sdk
        .open({ binaryPath: settings.binaryPath, environment, cwd: request.cwd })
        .pipe(
          Effect.provideService(AgentScope, agentScope),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      const autoTier = copilotAutoTier(modelSelection);
      const text = yield* copilotCall("complete", () =>
        client.complete(
          {
            ...ISOLATED,
            workingDirectory: request.cwd,
            model: copilotModel(modelSelection),
            ...(autoTier === undefined ? {} : { github: { capi: { autoTier } } }),
            inference: copilotInference(modelSelection),
          },
          { prompt: request.prompt, ...(attachments.length === 0 ? {} : { attachments }) },
        ),
      );
      if (!text.trim()) {
        return yield* new TextGenerationError({
          operation,
          detail: "GitHub Copilot returned empty output.",
        });
      }
      return yield* TextGenerationOperations.decodeJsonReply(request, "GitHub Copilot", text);
    },
    (effect, { operation }) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: TIMEOUT,
          orElse: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "GitHub Copilot request timed out." }),
            ),
        }),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: copilotFailureMessage(cause),
                cause,
              }),
        ),
      ),
  );

  return TextGenerationOperations.fromRunner(
    "CopilotTextGeneration",
    TextGenerationOperations.withoutInvestigation("GitHub Copilot", run),
  );
});
