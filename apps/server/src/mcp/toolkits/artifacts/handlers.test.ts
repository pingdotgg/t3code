import { CommandId, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadArtifactService from "../../../orchestration-v2/ThreadArtifactService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ArtifactsHandlers from "./handlers.ts";
import { ArtifactsToolkit } from "./tools.ts";

const caller = ThreadId.make("caller");
const other = ThreadId.make("other");
const now = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");

const layerSupport = ThreadArtifactService.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-mcp-artifacts-",
      name: "mcp-artifacts",
    }),
  ),
);
const layerToolkit = McpToolAccess.HandlersLayer.layer(ArtifactsHandlers.layer).pipe(
  Layer.provideMerge(layerSupport),
);

const seedThread = Effect.fn("seedArtifactThread")(function* (
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
) {
  const sink = yield* EventSink.EventSinkV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* sink.write({
    events: [
      threadCreatedEvent(`${threadId}:created`, makeThread(threadId, now, { runtimeMode })),
      runEvent(
        `${threadId}:run`,
        "run.created",
        makeRun(threadId, RunId.make(`${threadId}:run`), now, { status: "running" }),
      ),
    ],
  });
  yield* orchestrator.dispatch({
    type: "thread.artifacts.record",
    commandId: CommandId.make(`${threadId}:artifacts`),
    threadId,
    artifacts: [
      {
        url: "https://claude.ai/artifact/A1",
        artifactId: "A1",
        title: "Report",
        publishedAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    ],
    scanned: true,
  });
});

const removeArtifact = Effect.fn("removeThreadArtifact")(function* (
  input: { readonly threadId?: ThreadId; readonly artifactId: string },
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration"],
) {
  const toolkit = yield* ArtifactsToolkit;
  return yield* toolkit.handle("remove_thread_artifact", input).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((chunk) => chunk.at(-1)!.result),
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "provider-session-1",
      thread: {
        threadId: caller,
        providerSessionId: "provider-session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(capabilities),
      issuedAt: 1,
    }),
  );
});

it.layer(layerToolkit)("remove_thread_artifact", (it) => {
  it.effect("removes a listed artifact from threads the caller may change", () =>
    Effect.gen(function* () {
      yield* seedThread(caller, "approval-required");
      yield* seedThread(other, "full-access");

      expect(yield* removeArtifact({ artifactId: "unknown" })).toEqual({ wasListed: false });
      expect(yield* removeArtifact({ artifactId: "A1" })).toEqual({ wasListed: true });
      expect(yield* removeArtifact({ artifactId: "A1" })).toEqual({ wasListed: false });

      expect(
        yield* removeArtifact({ threadId: other, artifactId: "A1" }).pipe(Effect.flip),
      ).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(
        yield* removeArtifact({ artifactId: "A1" }, ["issues"]).pipe(Effect.flip),
      ).toMatchObject({ _tag: "McpCapabilityUnavailableError", capability: "orchestration" });
      expect(
        yield* removeArtifact({ threadId: ThreadId.make("missing"), artifactId: "A1" }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ _tag: "ArtifactThreadNotFoundError" });
    }),
  );
});
