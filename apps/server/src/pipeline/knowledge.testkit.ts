import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeMessage,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { BwsMetadata } from "./references/bwsMetadata.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as Knowledge from "./layer.ts";

const persistence = makePersistenceLayers();

const files = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspaceEntries.layer),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(
    KnownWorkspaces.layer.pipe(
      Layer.provide(ProjectStore.layer),
      Layer.provide(GitVcsDriver.layer),
      Layer.provide(VcsProcess.layer),
      Layer.provide(ServerSettings.layerTest()),
    ),
  ),
);

const bws = Layer.succeed(BwsMetadata, {
  list: () =>
    Effect.succeed({
      configured: true,
      keys: [
        {
          key: "BILLING_KEY",
          note: "Billing integration",
          reference: "bws://BILLING_KEY",
        },
      ],
    }),
});

export const layerKnowledgeTest = Knowledge.layer.pipe(
  Layer.provide(files),
  Layer.provide(WorkspaceEntries.layer),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(bws),
  Layer.provideMerge(persistence.layerAll),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "pipeline-knowledge-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

export const addThread = Effect.fn("PipelineKnowledgeTest.addThread")(function* (
  threadId: string,
  title = `Thread ${threadId}`,
) {
  const sink = yield* EventSink.EventSinkV2;
  const thread = makeThread(ThreadId.make(threadId), yield* DateTime.now, { title });
  yield* sink.write({ events: [threadCreatedEvent(`created:${threadId}`, thread)] });
  return thread;
});

export const saveMessage = Effect.fn("PipelineKnowledgeTest.saveMessage")(function* (options: {
  readonly eventId?: string;
  readonly threadId: string;
  readonly id: string;
  readonly text: string;
  readonly role?: "user" | "assistant" | "system";
  readonly streaming?: boolean;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const message = makeMessage(
    ThreadId.make(options.threadId),
    MessageId.make(options.id),
    yield* DateTime.now,
    {
      text: options.text,
      role: options.role ?? "user",
      streaming: options.streaming ?? false,
    },
  );
  yield* sink.write({ events: [messageUpdatedEvent(options.eventId ?? options.id, message)] });
  return message;
});
