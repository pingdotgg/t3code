import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { contextAgentBoardTarget } from "./ContextAgentBoard.ts";

const at = DateTime.makeUnsafe(0);

const providerThread = (input: {
  readonly driver: string;
  readonly instance: string;
  readonly nativeId: string | null;
  readonly lastRunOrdinal: number | null;
}): OrchestrationV2ProviderThread => {
  const driver = ProviderDriverKind.make(input.driver);
  return {
    id: ProviderThreadId.make(`${input.instance}:${input.nativeId ?? "none"}`),
    driver,
    providerInstanceId: ProviderInstanceId.make(input.instance),
    providerSessionId: null,
    appThreadId: ThreadId.make("thread"),
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: input.nativeId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: input.lastRunOrdinal,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
};

const instances = {
  [ProviderInstanceId.make("contextAgent")]: {
    driver: ProviderDriverKind.make("contextAgent"),
    config: { appUrl: "http://127.0.0.1:5190" },
  },
};

it("finds the engine conversation of the thread's latest context-agent provider thread", () => {
  const target = (threads: ReadonlyArray<OrchestrationV2ProviderThread>) =>
    Option.getOrNull(contextAgentBoardTarget(threads, instances));
  const claude = providerThread({
    driver: "claudeAgent",
    instance: "claudeAgent",
    nativeId: "claude-session",
    lastRunOrdinal: 9,
  });
  assert.isNull(target([claude]));
  // A session that has not started yet has no engine conversation.
  assert.isNull(
    target([
      providerThread({
        driver: "contextAgent",
        instance: "contextAgent",
        nativeId: null,
        lastRunOrdinal: null,
      }),
    ]),
  );
  assert.deepEqual(
    target([
      providerThread({
        driver: "contextAgent",
        instance: "contextAgent",
        nativeId: "earlier",
        lastRunOrdinal: 2,
      }),
      claude,
      providerThread({
        driver: "contextAgent",
        instance: "contextAgent",
        nativeId: "latest",
        lastRunOrdinal: 5,
      }),
    ]),
    { appUrl: "http://127.0.0.1:5190", sessionId: "latest" },
  );
  // An instance left at its defaults has no entry in the settings.
  assert.deepEqual(
    target([
      providerThread({
        driver: "contextAgent",
        instance: "contextAgentWork",
        nativeId: "session",
        lastRunOrdinal: 1,
      }),
    ]),
    { appUrl: "http://127.0.0.1:5173", sessionId: "session" },
  );
});
