import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { isWorkspaceVideoPreviewPath } from "@t3tools/shared/filePreview";
import { classifyMarkdownImageSource } from "@t3tools/shared/markdownLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import { readFileRevision } from "./MediaFile.ts";
import * as VideoRenditions from "./VideoRenditions.ts";

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const fileSystem = yield* FileSystem.FileSystem;
  const renditions = yield* VideoRenditions.VideoRenditions;

  // Runs for every turn item; most return early, so avoid a span per event.
  const handle = Effect.fnUntraced(
    function* (event: OrchestrationV2DomainEvent) {
      if (
        event.type !== "turn-item.updated" ||
        event.payload.type !== "assistant_message" ||
        event.payload.streaming ||
        !/!\[|<img\b/i.test(event.payload.text)
      ) {
        return;
      }
      const formats = yield* renditions.formatsInUse;
      if (formats.length === 0) return;
      const { chatMarkdownImageSources } = yield* Effect.promise(
        () => import("@t3tools/shared/markdownPipeline"),
      );
      const thread = yield* projections.getThread(event.threadId);
      const project = yield* projects.getById(thread.projectId);
      if (Option.isNone(project)) return;
      const workspaceRoot = thread.worktreePath ?? project.value.workspaceRoot;
      for (const destination of new Set(chatMarkdownImageSources(event.payload.text))) {
        // The clients' own rule. It refuses network paths, which Windows would sign in to.
        const source = classifyMarkdownImageSource(destination, workspaceRoot);
        if (source._tag !== "WorkspaceFile" || !isWorkspaceVideoPreviewPath(source.path)) continue;
        const path = yield* fileSystem.realPath(source.path).pipe(Effect.orElseSucceed(() => null));
        const revision = path === null ? null : yield* readFileRevision(path);
        if (path === null || revision === null) continue;
        for (const format of formats) yield* renditions.prepareAhead({ path, revision, format });
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not prepare a reply's videos.", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  yield* forkParked(Stream.runForEach(engine.streamReactorEvents("withTurnItems"), handle));
});

/**
 * Makes the smaller copies of a reply's videos as the reply finishes, so they are ready by the
 * time someone on another device opens it.
 */
export const layer = Layer.effectDiscard(make);
