import { assert, describe, it } from "@effect/vitest";
import {
  CHAT_THREAD_TAG,
  isChatThread,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { makeSubagentChildThread } from "../subagentProjection.ts";

const now = DateTime.makeUnsafe("2026-12-04T00:00:00.000Z");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

function makeParentThread(tags?: ReadonlyArray<string>): OrchestrationV2AppThread {
  const id = ThreadId.make("thread:parent");
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:subagent-chat-tag"),
    title: "Parent thread",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...(tags === undefined ? {} : { tags }),
  };
}

function makeChild(parentThread: OrchestrationV2AppThread): OrchestrationV2AppThread {
  return makeSubagentChildThread({
    parentThread,
    childThreadId: ThreadId.make("thread:subagent-child"),
    parentNodeId: NodeId.make("node:parent-task"),
    activeProviderThreadId: null,
    providerInstanceId: instanceId,
    modelSelection,
    title: "Child subagent",
    now,
    createdBy: "agent",
    creationSource: "mcp",
  });
}

describe("makeSubagentChildThread Chat tag handling", () => {
  it("strips t3:chat and omits tags when the parent only has t3:chat", () => {
    const parent = makeParentThread([CHAT_THREAD_TAG]);
    const child = makeChild(parent);

    assert.isTrue(isChatThread(parent));
    assert.isFalse(isChatThread(child));
    assert.isUndefined(child.tags);
    assert.isFalse(Object.hasOwn(child, "tags"));
  });

  it("strips all t3:chat entries while preserving non-Chat tags in order", () => {
    const parent = makeParentThread([CHAT_THREAD_TAG, "team-a", CHAT_THREAD_TAG, "urgent"]);
    const child = makeChild(parent);

    assert.isFalse(isChatThread(child));
    assert.deepEqual(child.tags, ["team-a", "urgent"]);
  });

  it("preserves tags unchanged when t3:chat is absent", () => {
    const withCustomTags = makeChild(makeParentThread(["team-a", "urgent"]));
    assert.isFalse(isChatThread(withCustomTags));
    assert.deepEqual(withCustomTags.tags, ["team-a", "urgent"]);

    const withEmptyTags = makeChild(makeParentThread([]));
    assert.isFalse(isChatThread(withEmptyTags));
    assert.deepEqual(withEmptyTags.tags, []);
    assert.isTrue(Object.hasOwn(withEmptyTags, "tags"));

    const withoutTags = makeChild(makeParentThread(undefined));
    assert.isFalse(isChatThread(withoutTags));
    assert.isUndefined(withoutTags.tags);
    assert.isFalse(Object.hasOwn(withoutTags, "tags"));
  });
});
