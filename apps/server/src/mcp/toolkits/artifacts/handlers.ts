import type { ArtifactError, ArtifactSummary } from "@t3tools/contracts/artifacts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { isTextArtifact } from "@t3tools/shared/artifacts";
import * as Effect from "effect/Effect";

import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as ArtifactStore from "../../../t4/artifacts/ArtifactStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { ArtifactsToolkit } from "./tools.ts";

const LISTED = 25;
// Longer files are read from their path, so one call cannot fill the agent's context.
const TEXT_CHARS = 60_000;

const failure = (error: ArtifactError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "storage" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const listed = (artifact: ArtifactSummary) => ({
  artifactId: artifact.id,
  title: artifact.title,
  fileName: artifact.latest.fileName,
  version: artifact.latest.version,
  lastEditedBy: artifact.latest.author,
  updatedAt: artifact.updatedAt,
});

export const layer = McpToolAccess.toLayer(ArtifactsToolkit, {
  t4_artifact_publish: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const { scope, caller, limits } = yield* loadCaller();
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        "t4_artifact_publish",
      );
      if ((input.path === undefined) === (input.content === undefined)) {
        return yield* invalid("Pass exactly one of path or content.");
      }
      if (input.content !== undefined && input.fileName === undefined) {
        return yield* invalid("Pass fileName with content, such as proposal.md.");
      }
      const details = {
        title: input.title,
        note: input.note,
        artifactId: input.artifactId,
        baseVersion: input.baseVersion,
        threadId: thread.threadId,
        projectId: caller?.projectId ?? null,
        author: "agent" as const,
      };
      const { artifact, outcome, missing } =
        input.path === undefined
          ? yield* store.publishText({
              ...details,
              fileName: input.fileName!,
              content: input.content!,
            })
          : yield* store.publishFile({
              ...details,
              path: input.path,
              root: yield* threadWorkspaceRoot(thread.threadId),
              confined: limits.runtimeMode !== "full-access",
            });
      const { latest } = artifact;
      return {
        artifact: {
          artifactId: artifact.id,
          title: artifact.title,
          version: latest.version,
          fileName: latest.fileName,
          attachmentId: latest.attachmentId,
          mimeType: latest.mimeType,
          sizeBytes: latest.sizeBytes,
        },
        path: yield* store.filePath(latest),
        message: [
          outcome === "unchanged"
            ? `Already published: version ${latest.version} has the same contents.`
            : `Version ${latest.version} is open beside the chat. Don't restate its contents; say what to look at or decide.`,
          ...(missing.length === 0
            ? []
            : [
                `These local files were not found, so the page shows without them: ${missing.slice(0, 10).join(", ")}. Fix the paths and publish again.`,
              ]),
        ].join(" "),
      };
    }).pipe(Effect.catchTags({ ArtifactError: (error) => Effect.fail(failure(error)) })),
  ),
  t4_artifact_read: McpToolAccess.readsPrivate((input) =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      if (input.artifactId === undefined) {
        const { artifacts } = yield* store.list({
          limit: LISTED,
          ...(input.query === undefined ? {} : { query: input.query }),
        });
        return { artifacts: artifacts.map(listed) };
      }
      const artifact = yield* store.endEdit(input.artifactId);
      const version =
        input.version === undefined
          ? artifact.latest
          : artifact.versions.find((candidate) => candidate.version === input.version);
      if (version === undefined) {
        return yield* invalid(
          `That artifact has no version ${input.version}. The newest is ${artifact.latest.version}.`,
        );
      }
      const path = yield* store.filePath(version);
      const text = isTextArtifact(version) ? yield* store.readText(version) : undefined;
      return {
        artifacts: [listed(artifact)],
        file: {
          version: version.version,
          path,
          ...(text === undefined ? {} : { text: text.slice(0, TEXT_CHARS) }),
          ...(text !== undefined && text.length > TEXT_CHARS ? { truncated: true } : {}),
        },
        versions: artifact.versions.map(({ version, author, note, createdAt }) => ({
          version,
          by: author,
          note,
          createdAt,
        })),
      };
    }).pipe(Effect.catchTags({ ArtifactError: (error) => Effect.fail(failure(error)) })),
  ),
});
