import { RegistryContext } from "@effect/atom-react";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  MessageId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { act, memo, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  v2MessageRow,
  v2Now,
  v2Projection,
  v2ThreadId,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import { LiveReplyRow } from "../features/threads/LiveReplyRow";
import {
  createThreadFeedGrouping,
  type GroupedThreadFeedRow,
} from "../features/threads/pending-thread-feed";

const environmentId = EnvironmentId.make("environment-1");

const thread = await vi.hoisted(async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { EMPTY_ENVIRONMENT_THREAD_STATE } = await import("@t3tools/client-runtime/state/threads");
  return { state: Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)) };
});

vi.mock("./threads", async () => {
  const { createEnvironmentThreadDetailAtoms } =
    await import("@t3tools/client-runtime/state/threads");
  return { environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => thread.state) };
});
vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: { environmentId: "environment-1", id: "thread-v2" },
    selectedThreadCreation: null,
    selectedThreadDetailRef: { environmentId: "environment-1", threadId: "thread-v2" },
  }),
}));
vi.mock("./acknowledged-thread-messages", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    acknowledgedThreadMessagesAtom: Atom.make([]),
    pruneCaughtUpAcknowledgedThreadMessages: () => {},
  };
});
vi.mock("./use-thread-outbox", () => ({ useThreadOutboxMessages: () => ({}) }));
vi.mock("./preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})) };
});

import { useSelectedThreadFeed } from "./use-selected-thread-feed";

const question = v2MessageRow("Question", 0);

function replyRow(text: string, streaming: boolean): OrchestrationV2ProjectedTurnItem {
  const id = TurnItemId.make("reply");
  return {
    position: 1,
    visibility: "local",
    sourceThreadId: v2ThreadId,
    sourceItemId: id,
    item: {
      id,
      threadId: v2ThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: streaming ? "running" : "completed",
      title: null,
      startedAt: v2Now,
      completedAt: streaming ? null : v2Now,
      updatedAt: v2Now,
      type: "assistant_message",
      messageId: MessageId.make("reply"),
      text,
      streaming,
    },
  };
}

let sequence = 0;
// Every streamed update also moves the thread's sequence.
function showReply(text: string, streaming = true) {
  const reply = replyRow(text, streaming);
  sequence += 1;
  return AsyncResult.success({
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    sequence,
    data: Option.some({
      ...v2Projection,
      turnItems: [question.item, reply.item],
      visibleTurnItems: [question, reply],
    }),
  });
}

it("re-renders only the streaming reply's row as its text grows", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const registry = AtomRegistry.make();
  registry.set(thread.state, showReply("Hel"));
  const renders = { feed: 0, rows: new Map<string, number>() };

  const Row = memo(function Row(props: { readonly row: GroupedThreadFeedRow }) {
    renders.rows.set(props.row.id, (renders.rows.get(props.row.id) ?? 0) + 1);
    return <p>{props.row.type === "message" ? props.row.message.text : null}</p>;
  });
  function Feed() {
    renders.feed += 1;
    const [group] = useState(createThreadFeedGrouping);
    return group(useSelectedThreadFeed(), {}).map((row) => (
      <LiveReplyRow key={row.id} entry={row} environmentId={environmentId} threadId={v2ThreadId}>
        {(live) => <Row row={live} />}
      </LiveReplyRow>
    ));
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() =>
    root.render(
      <RegistryContext value={registry}>
        <Feed />
      </RegistryContext>,
    ),
  );
  expect(container.textContent).toBe("QuestionHel");
  expect(renders).toEqual({
    feed: 1,
    rows: new Map([
      ["Question", 1],
      ["reply", 1],
    ]),
  });

  act(() => registry.set(thread.state, showReply("Hello")));
  expect(container.textContent).toBe("QuestionHello");
  expect(renders).toEqual({
    feed: 1,
    rows: new Map([
      ["Question", 1],
      ["reply", 2],
    ]),
  });

  act(() => registry.set(thread.state, showReply("Hello there", false)));
  expect(container.textContent).toBe("QuestionHello there");
  expect(renders.feed).toBe(2);
  expect(renders.rows.get("Question")).toBe(1);
});
