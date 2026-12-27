import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeTurnUsageCheckpoints } from "./turnUsageCheckpoints.ts";
import * as DateTime from "effect/DateTime";

import {
  makeProviderEventRoutingState,
  makeProviderSnapshotFilter,
  type ProviderEventRouteIdentity,
  type ProviderEventRoutingState,
  routeProviderEvent,
  refuseChild,
  selectInheritedBackgroundTurnItems,
} from "./RunExecutionService.ts";

type Event = ProviderAdapter.ProviderAdapterEvent;
type WorkflowAgent = NonNullable<OrchestrationV2Subagent["workflow"]>["agents"][number];

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const at = DateTime.makeUnsafe(0);

const identityFor = (key: string, attempt = "1"): ProviderEventRouteIdentity => ({
  threadId: ThreadId.make(`thread:${key}`),
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}:${attempt}`),
  providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
});

/** Whether `identity`'s run accepts `event`, and the routing state after it. */
const route = (
  event: Event,
  identity: ProviderEventRouteIdentity,
  state: ProviderEventRoutingState,
) => routeProviderEvent(event, identity, state);
const accepts = (
  event: Event,
  identity: ProviderEventRouteIdentity,
  state: ProviderEventRoutingState,
) => route(event, identity, state)[0];

const rootTerminal = (
  identity: ProviderEventRouteIdentity,
  providerTurnId: ProviderTurnId,
): Event => ({
  type: "turn.terminal",
  driver,
  providerThreadId: identity.providerThreadId,
  providerTurnId,
  runOrdinal: 1,
  status: "completed",
  failure: null,
  threadDisposition: "reusable",
});

const providerTurn = (input: {
  readonly id: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly runAttemptId: RunAttemptId | null;
  readonly status: "running" | "interrupted";
  readonly threadId?: ThreadId;
}): Event => ({
  type: "provider_turn.updated",
  driver,
  ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
  providerTurn: {
    id: input.id,
    providerThreadId: input.providerThreadId,
    nodeId: NodeId.make(`node:${input.id}`),
    runAttemptId: input.runAttemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: input.status,
    startedAt: at,
    completedAt: null,
  },
});

it("checkpoints only counters of an unviewed running turn and flushes the latest before settlement", () => {
  const usage = makeTurnUsageCheckpoints();
  const root = identityFor("usage");
  const first = providerTurn({
    id: ProviderTurnId.make("turn"),
    providerThreadId: root.providerThreadId,
    runAttemptId: root.attemptId,
    status: "running",
  });
  assert(first.type === "provider_turn.updated");
  const update = (usedTokens: number, model = "original") => ({
    ...first,
    providerTurn: {
      ...first.providerTurn,
      model,
      tokenUsage: { usedTokens, updatedAt: DateTime.formatIso(at) },
    },
  });
  assert.isFalse(usage.offer(update(1), 0, false).hold);
  assert.isTrue(usage.offer(update(2), 1, false).hold);
  const deadline = usage.dueAt();
  assert.isTrue(usage.offer(update(3), 2, false).hold);
  assert.isUndefined(usage.takeDue(deadline - 1));
  assert.deepEqual(usage.takeDue(deadline), update(3));
  assert.isFalse(usage.offer(update(4), deadline + 1, true).hold);
  assert.isFalse(usage.offer(update(5, "changed"), deadline + 2, false).hold);
  assert.isTrue(usage.offer(update(6, "changed"), deadline + 3, false).hold);
  // Claude's weak ref follows each reply; writing every move would undo the hold.
  const claude = makeTurnUsageCheckpoints();
  const replied = (usedTokens: number, nativeId: string) => {
    const event = update(usedTokens);
    const nativeTurnRef = { driver, nativeId, strength: "weak" as const };
    return { ...event, providerTurn: { ...event.providerTurn, nativeTurnRef } };
  };
  assert.isFalse(claude.offer(replied(1, "reply-1"), 0, false).hold);
  assert.isTrue(claude.offer(replied(2, "reply-2"), 1, false).hold);
  assert.deepEqual(claude.finish(), replied(2, "reply-2"));
  assert.deepEqual(
    usage.offer(
      { ...first, providerTurn: { ...first.providerTurn, status: "interrupted" } },
      deadline + 4,
      false,
    ).flush,
    update(6, "changed"),
  );
  assert.isUndefined(usage.finish());
});

const assistantMessage = (threadId: ThreadId, runId: RunId | null): Event => ({
  type: "message.updated",
  driver,
  message: {
    id: MessageId.make(`message:${threadId}`),
    threadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "hello",
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: at,
    updatedAt: at,
  },
});

const childCreated = (child: ThreadId, parent: ThreadId, root: ThreadId): Event => ({
  type: "app_thread.created",
  driver,
  appThread: {
    createdBy: "agent",
    creationSource: "provider",
    id: child,
    projectId: ProjectId.make("project:routing"),
    title: child,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: root },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
});

const subagent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly childThreadId: ThreadId;
  readonly providerThreadId?: ProviderThreadId;
  readonly members?: ReadonlyArray<ThreadId>;
}): OrchestrationV2Subagent => ({
  id: NodeId.make(`node:subagent:${input.childThreadId}`),
  threadId: input.threadId,
  runId: input.runId,
  parentNodeId: NodeId.make(`node:${input.threadId}`),
  origin: "provider_native",
  createdBy: "agent",
  driver,
  providerInstanceId,
  providerThreadId: input.providerThreadId ?? null,
  childThreadId: input.childThreadId,
  nativeTaskRef: null,
  prompt: "Work",
  title: "Work",
  model: null,
  status: "running",
  result: null,
  startedAt: null,
  completedAt: null,
  updatedAt: at,
  ...(input.members === undefined
    ? {}
    : {
        workflow: {
          phases: [],
          agents: input.members.map((childThreadId, index): WorkflowAgent => ({
            index,
            label: "Reviewer",
            state: "running",
            childThreadId,
          })),
        },
      }),
});
const subagentUpdated = (row: OrchestrationV2Subagent): Event => ({
  type: "subagent.updated",
  driver,
  subagent: row,
});

const providerThreadUpdated = (id: ProviderThreadId, appThreadId: ThreadId): Event => ({
  type: "provider_thread.updated",
  driver,
  providerThread: {
    id,
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
  },
});

const itemBase = (input: {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly providerThreadId?: ProviderThreadId | null;
}) => ({
  id: input.id,
  threadId: input.threadId,
  runId: input.runId,
  nodeId: NodeId.make(`node:${input.id}`),
  providerThreadId: input.providerThreadId ?? null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: input.status,
  title: null,
  startedAt: at,
  completedAt: null,
  updatedAt: at,
});
const subagentItem = (
  input: Parameters<typeof itemBase>[0] & { readonly childThreadId?: ThreadId },
): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
  ...itemBase(input),
  type: "subagent",
  subagentId: NodeId.make(`node:${input.id}`),
  origin: "provider_native",
  driver,
  providerInstanceId,
  childThreadId: input.childThreadId ?? null,
  prompt: "Work",
  result: null,
});
const reasoningItem = (input: Parameters<typeof itemBase>[0]): OrchestrationV2TurnItem => ({
  ...itemBase(input),
  type: "reasoning",
  text: "thinking",
  streaming: false,
});
const todoItem = (input: Parameters<typeof itemBase>[0]): OrchestrationV2TurnItem => ({
  ...itemBase(input),
  type: "todo_list",
  planId: PlanId.make(`plan:${input.id}`),
  steps: [],
});
const itemUpdated = (turnItem: OrchestrationV2TurnItem): Event => ({
  type: "turn_item.updated",
  driver,
  turnItem,
});

describe("RunExecutionService provider event routing", () => {
  it("routes shared-runtime events only to their owning root run", () => {
    const first = identityFor("shared:first");
    const second = identityFor("shared:second");
    const firstTurnId = ProviderTurnId.make("provider-turn:shared:first");
    const turn = providerTurn({
      id: firstTurnId,
      providerThreadId: first.providerThreadId,
      runAttemptId: first.attemptId,
      status: "running",
      threadId: first.threadId,
    });
    const [firstAccepted, firstAfterTurn] = route(
      turn,
      first,
      makeProviderEventRoutingState({ identity: first, providerTurnId: null }),
    );
    const [secondAccepted, secondAfterTurn] = route(
      turn,
      second,
      makeProviderEventRoutingState({ identity: second, providerTurnId: null }),
    );
    assert.isTrue(firstAccepted);
    assert.isFalse(secondAccepted);
    const message = assistantMessage(first.threadId, first.runId);
    assert.isTrue(accepts(message, first, firstAfterTurn));
    assert.isFalse(accepts(message, second, secondAfterTurn));
    const forward = makeProviderSnapshotFilter(second);
    assert.isTrue(forward(turn));
    assert.isFalse(forward(message));
    assert.isTrue(forward(assistantMessage(second.threadId, second.runId)));
    const terminal = rootTerminal(first, firstTurnId);
    assert.isTrue(accepts(terminal, first, firstAfterTurn));
    assert.isFalse(accepts(terminal, second, secondAfterTurn));
    assert.isTrue(forward(terminal));
    assert.isFalse(forward(message));
  });

  it("routes only enrolled workflow members after the root turn ends", () => {
    const identity = identityFor("late-child");
    const root = identity.threadId;
    const rootTurnId = ProviderTurnId.make("provider-turn:late-child");
    const early = ThreadId.make("thread:late-child:early");
    const late = ThreadId.make("thread:late-child:late");
    const descendant = ThreadId.make("thread:late-child:descendant");
    const member = ThreadId.make("thread:late-child:member");
    const initial = makeProviderEventRoutingState({ identity, providerTurnId: rootTurnId });

    const [earlyAccepted, live] = route(childCreated(early, root, root), identity, initial);
    assert.isTrue(earlyAccepted);
    const [descendantAccepted, withDescendant] = route(
      childCreated(descendant, early, root),
      identity,
      live,
    );
    assert.isTrue(descendantAccepted);
    const [terminalAccepted, ended] = route(
      rootTerminal(identity, rootTurnId),
      identity,
      withDescendant,
    );
    assert.isTrue(terminalAccepted);
    assert.isTrue(ended.ownedThreadIds.has(early));

    // After the root ended, a new direct child is not adopted.
    const [lateAccepted, afterLate] = route(childCreated(late, root, root), identity, ended);
    assert.isFalse(lateAccepted);
    assert.isFalse(afterLate.ownedThreadIds.has(late));
    // Unless it names this run as the one that shows it.
    const lateFor = (runId: RunId): Event => {
      const created = childCreated(late, root, root);
      assert(created.type === "app_thread.created");
      return { ...created, runId };
    };
    assert.isFalse(accepts(lateFor(RunId.make("run:late-child:other")), identity, ended));
    const [ownAccepted, afterOwn] = route(lateFor(identity.runId), identity, ended);
    assert.isTrue(ownAccepted);
    assert.isTrue(accepts(assistantMessage(late, null), identity, afterOwn));
    // Nor is a member nobody enrolled.
    assert.isFalse(accepts(childCreated(member, early, root), identity, ended));

    // A coordinator row from another run does not enroll members for this one.
    const [foreignAccepted, afterForeign] = route(
      subagentUpdated(
        subagent({
          threadId: early,
          runId: RunId.make("run:late-child:other"),
          childThreadId: descendant,
          members: [member],
        }),
      ),
      identity,
      ended,
    );
    assert.isTrue(foreignAccepted);
    assert.isFalse(accepts(childCreated(member, descendant, root), identity, afterForeign));

    // This run's coordinator enrolls the member under exactly that coordinator.
    const coordinator = subagent({
      threadId: root,
      runId: identity.runId,
      childThreadId: early,
      members: [member, descendant],
    });
    const [workflowAccepted, afterWorkflow] = route(subagentUpdated(coordinator), identity, ended);
    assert.isTrue(workflowAccepted);
    assert.isFalse(accepts(childCreated(member, root, root), identity, afterWorkflow));
    const [memberAccepted, afterMember] = route(
      childCreated(member, early, root),
      identity,
      afterWorkflow,
    );
    assert.isTrue(memberAccepted);
    assert.isTrue(afterMember.ownedThreadIds.has(member));
    const refused = refuseChild(afterMember, { id: member, activeProviderThreadId: null });
    const [completed, , completion] = route(
      subagentUpdated({ ...coordinator, status: "completed" }),
      identity,
      refused,
    );
    assert.isTrue(completed);
    assert.ok(completion.type === "subagent.updated");
    assert.deepEqual(
      completion.subagent.workflow?.agents.map((agent) => agent.childThreadId),
      [undefined, descendant],
    );

    // Other late threads under the coordinator or an unowned parent stay out.
    assert.isFalse(
      accepts(childCreated(ThreadId.make("thread:late-child:stray"), late, root), identity, ended),
    );
    const strayDescendant = ThreadId.make("thread:late-child:stray-descendant");
    const [strayAccepted, afterStray] = route(
      childCreated(strayDescendant, early, root),
      identity,
      afterWorkflow,
    );
    assert.isFalse(strayAccepted);
    assert.isFalse(afterStray.ownedThreadIds.has(strayDescendant));
  });

  it("blocks run-owned writes and re-adoption after a refused child offer", () => {
    const identity = identityFor("live-root");
    const parent = ThreadId.make("deleted-parent");
    const child = ThreadId.make("refused");
    const sibling = ThreadId.make("sibling");
    const providerThreadId = ProviderThreadId.make("provider:refused");
    const initial = makeProviderEventRoutingState({
      identity,
      providerTurnId: null,
      relatedThreadIds: [parent, sibling],
    });
    const task = {
      ...subagent({
        threadId: parent,
        runId: identity.runId,
        childThreadId: child,
        providerThreadId,
      }),
      runId: null,
    };
    const [started, running] = route(
      subagentUpdated({ ...task, childThreadId: null, providerThreadId: null }),
      identity,
      initial,
    );
    assert.isTrue(started);
    const [, offered] = route(childCreated(child, parent, identity.threadId), identity, running);
    const refused = refuseChild(offered, { id: child, activeProviderThreadId: providerThreadId });
    const terminal = { ...task, status: "completed" as const };
    const [accepted, after, event] = route(subagentUpdated(terminal), identity, refused);
    assert.isTrue(accepted);
    assert.deepEqual(
      event,
      subagentUpdated({ ...terminal, childThreadId: null, providerThreadId: null }),
    );
    const item = subagentItem({
      id: TurnItemId.make("task"),
      threadId: parent,
      runId: identity.runId,
      childThreadId: child,
      status: "completed",
    });
    const [finished, , finishedItem] = route(itemUpdated(item), identity, after);
    assert.isTrue(finished);
    assert.deepEqual(finishedItem, itemUpdated({ ...item, childThreadId: null }));
    const [, resumed] = route(
      subagentUpdated({ ...task, threadId: identity.threadId, runId: identity.runId }),
      identity,
      after,
    );
    assert.isFalse(resumed.ownedThreadIds.has(child));
    assert.isFalse(accepts(assistantMessage(child, identity.runId), identity, after));
    assert.isFalse(accepts(assistantMessage(child, null), identity, after));
    assert.isFalse(
      accepts(
        providerTurn({
          id: ProviderTurnId.make("refused-turn"),
          providerThreadId,
          runAttemptId: null,
          status: "running",
          threadId: child,
        }),
        identity,
        after,
      ),
    );
    assert.isTrue(accepts(assistantMessage(sibling, null), identity, after));
  });

  it("moves a child thread to the run that shows its subagent now", () => {
    const identity = identityFor("handoff");
    const root = identity.threadId;
    const rootTurnId = ProviderTurnId.make("provider-turn:handoff");
    const resumed = ThreadId.make("thread:handoff:resumed");
    const sibling = ThreadId.make("thread:handoff:sibling");
    const providerThreadOf = (child: ThreadId) => ProviderThreadId.make(`provider-thread:${child}`);
    const childTurn = (child: ThreadId, ordinal: number) =>
      providerTurn({
        id: ProviderTurnId.make(`provider-turn:${child}:${ordinal}`),
        providerThreadId: providerThreadOf(child),
        runAttemptId: null,
        status: "running",
      });
    const nextRun = RunId.make("run:handoff:2");
    const shownBy = (child: ThreadId, runId: RunId) =>
      subagentUpdated(
        subagent({
          threadId: root,
          runId,
          childThreadId: child,
          providerThreadId: providerThreadOf(child),
        }),
      );
    const ended = route(
      rootTerminal(identity, rootTurnId),
      identity,
      makeProviderEventRoutingState({
        identity,
        providerTurnId: rootTurnId,
        relatedThreadIds: [resumed, sibling],
        relatedProviderThreadIds: [providerThreadOf(resumed), providerThreadOf(sibling)],
      }),
    )[1];

    const [childTurnAccepted, withChildTurn] = route(childTurn(resumed, 1), identity, ended);
    assert.isTrue(childTurnAccepted);
    // A newer run now shows the resumed child, so its events leave this run.
    const [movedAccepted, afterMove] = route(shownBy(resumed, nextRun), identity, withChildTurn);
    assert.isFalse(movedAccepted);
    assert.isFalse(accepts(assistantMessage(resumed, null), identity, afterMove));
    assert.isFalse(accepts(childTurn(resumed, 1), identity, afterMove));
    assert.isFalse(accepts(childTurn(resumed, 2), identity, afterMove));
    assert.isTrue(accepts(assistantMessage(sibling, null), identity, afterMove));
    assert.isTrue(accepts(childTurn(sibling, 1), identity, afterMove));
    assert.isTrue(accepts(shownBy(sibling, identity.runId), identity, afterMove));

    // The run that took the child over adopts it once its subagent row arrives.
    const resuming: ProviderEventRouteIdentity = {
      ...identity,
      runId: nextRun,
      attemptId: RunAttemptId.make("attempt:handoff:2"),
    };
    const resumedTurn = ProviderTurnId.make("provider-turn:handoff:2");
    const resumingState = makeProviderEventRoutingState({
      identity: resuming,
      providerTurnId: resumedTurn,
    });
    assert.isFalse(accepts(assistantMessage(resumed, null), resuming, resumingState));
    const take = shownBy(resumed, nextRun);
    const [takeAccepted, afterTake] = route(take, resuming, resumingState);
    assert.isTrue(takeAccepted);
    assert.isTrue(accepts(assistantMessage(resumed, null), resuming, afterTake));

    // The pump sees the whole burst before the run processes the handoff.
    const forward = makeProviderSnapshotFilter(resuming, [sibling], resumedTurn);
    const descendant = ThreadId.make("thread:handoff:descendant");
    assert.isTrue(forward(assistantMessage(sibling, null)));
    assert.isFalse(forward(assistantMessage(resumed, null)));
    assert.isTrue(forward(take));
    assert.isTrue(forward(assistantMessage(resumed, null)));
    assert.isTrue(forward(childCreated(descendant, resumed, root)));
    assert.isTrue(forward(assistantMessage(descendant, null)));
    assert.isTrue(forward(rootTerminal(resuming, resumedTurn)));
    assert.isTrue(forward(assistantMessage(ThreadId.make("thread:other"), null)));
  });

  it("moves a child's own subagents along with it", () => {
    const first = identityFor("nested-handoff");
    const root = first.threadId;
    const second: ProviderEventRouteIdentity = {
      ...first,
      runId: RunId.make("run:nested-handoff:2"),
      attemptId: RunAttemptId.make("attempt:nested-handoff:2"),
    };
    const child = ThreadId.make("thread:nested-handoff:child");
    const nested = ThreadId.make("thread:nested-handoff:nested");
    // Claude reports a child's context usage on a provider thread that nothing else names.
    const usageOf = (thread: ThreadId) =>
      providerThreadUpdated(ProviderThreadId.make(`provider-thread:${thread}`), thread);
    const events = [
      childCreated(child, root, root),
      childCreated(nested, child, root),
      usageOf(child),
      usageOf(nested),
      subagentUpdated(subagent({ threadId: root, runId: second.runId, childThreadId: child })),
      childCreated(nested, child, root),
    ];
    const after = (identity: ProviderEventRouteIdentity, seen: ReadonlyArray<Event>) =>
      seen.reduce(
        (state, event) => route(event, identity, state)[1],
        makeProviderEventRoutingState({ identity, providerTurnId: null }),
      );

    const reply = assistantMessage(nested, null);
    assert.isTrue(accepts(reply, first, after(first, events.slice(0, 2))));
    // The second run starts after the nested subagent was created.
    assert.isTrue(accepts(reply, second, after(second, events.slice(4))));
    assert.isFalse(accepts(reply, first, after(first, events)));
    for (const usage of [usageOf(child), usageOf(nested)]) {
      assert.isTrue(accepts(usage, second, after(second, events.slice(4))));
      assert.isFalse(accepts(usage, first, after(first, events)));
    }
  });

  // Codex and OpenCode 1 announce a nested child without naming the run.
  it("keeps a working child's own subagents with the run that called it after its root turn", () => {
    const first = identityFor("nested-late");
    const root = first.threadId;
    const runOf = (ordinal: number): ProviderEventRouteIdentity => ({
      ...first,
      runId: RunId.make(`run:nested-late:${ordinal}`),
      attemptId: RunAttemptId.make(`attempt:nested-late:${ordinal}`),
    });
    const [second, third] = [runOf(2), runOf(3)];
    const turnId = ProviderTurnId.make("provider-turn:nested-late");
    const child = ThreadId.make("thread:nested-late:child");
    const nested = ThreadId.make("thread:nested-late:nested");
    const deeper = ThreadId.make("thread:nested-late:deeper");
    const start = (identity: ProviderEventRouteIdentity) =>
      makeProviderEventRoutingState({ identity, providerTurnId: turnId });
    const after = (
      identity: ProviderEventRouteIdentity,
      state: ProviderEventRoutingState,
      seen: ReadonlyArray<Event>,
    ) => seen.reduce((current, event) => route(event, identity, current)[1], state);
    const owners = (
      thread: ThreadId,
      runs: ReadonlyArray<readonly [ProviderEventRouteIdentity, ProviderEventRoutingState]>,
    ) =>
      runs
        .filter(([identity, state]) => accepts(assistantMessage(thread, null), identity, state))
        .map(([identity]) => identity.runId);

    const call = subagent({ threadId: root, runId: second.runId, childThreadId: child });
    const handoff = subagentUpdated(call);
    const nestedCall = subagentUpdated({
      ...subagent({ threadId: child, runId: second.runId, childThreadId: nested }),
      runId: null,
    });
    const spawns = [
      childCreated(nested, child, root),
      nestedCall,
      childCreated(deeper, nested, root),
    ];
    const olderRun = after(first, start(first), [
      childCreated(child, root, root),
      ...spawns,
      rootTerminal(first, turnId),
      handoff,
    ]);
    const callingRun = after(second, start(second), [handoff, rootTerminal(second, turnId)]);

    const runs = [
      [first, after(first, olderRun, spawns)],
      [second, after(second, callingRun, spawns)],
      [third, after(third, start(third), spawns)],
    ] as const;
    assert.deepEqual(owners(nested, runs), [second.runId]);
    assert.deepEqual(owners(deeper, runs), [second.runId]);

    // Once the call ends, the calling run takes in nothing new, so the older run keeps what it has.
    const settled = [
      subagentUpdated({ ...call, status: "completed", completedAt: at }),
      childCreated(nested, child, root),
    ];
    assert.deepEqual(
      owners(nested, [
        [first, after(first, olderRun, settled)],
        [second, after(second, callingRun, settled)],
      ]),
      [first.runId],
    );
  });

  it("keeps a child when an earlier run's call to it is reported again", () => {
    const older = identityFor("older-call");
    const root = older.threadId;
    const newer: ProviderEventRouteIdentity = {
      ...older,
      runId: RunId.make("run:older-call:2"),
      attemptId: RunAttemptId.make("attempt:older-call:2"),
    };
    const rootTurnId = ProviderTurnId.make("provider-turn:older-call");
    const child = ThreadId.make("thread:older-call:child");
    const providerThreadId = ProviderThreadId.make("provider-thread:older-call:child");
    const callBy = (identity: ProviderEventRouteIdentity, startedAt: number) => ({
      ...subagent({
        threadId: root,
        runId: identity.runId,
        childThreadId: child,
        providerThreadId,
      }),
      id: NodeId.make(`node:subagent:${identity.runId}`),
      startedAt: DateTime.makeUnsafe(startedAt),
    });
    // OpenCode 2 reports a call as its node, which names the child's provider thread, then its record.
    const reported = (call: OrchestrationV2Subagent): ReadonlyArray<Event> => [
      {
        type: "node.updated",
        driver,
        node: {
          id: call.id,
          threadId: call.threadId,
          runId: call.runId,
          parentNodeId: call.parentNodeId,
          rootNodeId: call.parentNodeId,
          kind: "subagent",
          status: call.status,
          countsForRun: false,
          providerThreadId: call.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: call.startedAt,
          completedAt: call.completedAt,
        },
      },
      subagentUpdated(call),
    ];
    const olderCall = callBy(older, 1);
    const handoff = [childCreated(child, root, root), ...reported(callBy(newer, 2))];
    const settled = reported({ ...olderCall, status: "completed", completedAt: at });
    const after = (identity: ProviderEventRouteIdentity, seen: ReadonlyArray<Event>) =>
      seen.reduce(
        (state, event) => route(event, identity, state)[1],
        makeProviderEventRoutingState({ identity, providerTurnId: rootTurnId }),
      );
    const olderRun = after(older, [
      childCreated(child, root, root),
      ...reported(olderCall),
      rootTerminal(older, rootTurnId),
      ...handoff,
    ]);
    const settledNode = settled[0]!;
    assert.isTrue(accepts(settledNode, older, olderRun));
    const runs = [
      [older, settled.reduce((state, event) => route(event, older, state)[1], olderRun)],
      [newer, after(newer, [...handoff, ...settled])],
    ] as const;

    const childUpdates: ReadonlyArray<Event> = [
      assistantMessage(child, null),
      providerTurn({
        id: ProviderTurnId.make("provider-turn:older-call:child"),
        providerThreadId,
        runAttemptId: null,
        status: "running",
      }),
      providerThreadUpdated(providerThreadId, child),
    ];
    for (const update of childUpdates) {
      assert.deepEqual(
        runs
          .filter(([identity, state]) => accepts(update, identity, state))
          .map(([run]) => run.runId),
        [newer.runId],
        update.type,
      );
    }
  });

  it("does not route a superseded attempt through a reused provider thread", () => {
    const oldAttempt = identityFor("restart", "old");
    const newAttempt = identityFor("restart", "new");
    const oldTurn = providerTurn({
      id: ProviderTurnId.make("provider-turn:restart:old"),
      providerThreadId: oldAttempt.providerThreadId,
      runAttemptId: oldAttempt.attemptId,
      status: "interrupted",
      threadId: oldAttempt.threadId,
    });
    assert.isFalse(
      accepts(
        oldTurn,
        newAttempt,
        makeProviderEventRoutingState({ identity: newAttempt, providerTurnId: null }),
      ),
    );
  });

  it("routes only exact same-thread background items inherited from settled runs", () => {
    const identity = identityFor("inherited");
    const prior = RunId.make("run:inherited:prior");
    const itemId = TurnItemId.make("turn-item:inherited");
    const initial = makeProviderEventRoutingState({
      identity,
      inheritedBackgroundTurnItems: [
        { id: itemId, runId: prior, nodeId: NodeId.make(`node:${itemId}`) },
      ],
      providerTurnId: null,
    });
    const inherited = { id: itemId, threadId: identity.threadId, runId: prior };
    const running = itemUpdated(subagentItem({ ...inherited, status: "running" }));

    const nodeCompleted = (id: string, runId = prior): Event => ({
      type: "node.updated",
      driver,
      node: {
        id: NodeId.make(id),
        threadId: identity.threadId,
        runId,
        parentNodeId: null,
        rootNodeId: NodeId.make("node:inherited:root"),
        kind: "tool_call",
        status: "completed",
        countsForRun: true,
        providerThreadId: identity.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: at,
        completedAt: at,
      },
    });

    const [runningAccepted, afterRunning] = route(running, identity, initial);
    assert.isTrue(runningAccepted);
    assert.isFalse(
      accepts(
        itemUpdated(
          subagentItem({
            ...inherited,
            runId: RunId.make("run:inherited:other"),
            status: "running",
          }),
        ),
        identity,
        afterRunning,
      ),
    );
    assert.isFalse(
      accepts(
        itemUpdated(
          subagentItem({
            ...inherited,
            id: TurnItemId.make("turn-item:unlisted"),
            status: "running",
          }),
        ),
        identity,
        afterRunning,
      ),
    );
    assert.isFalse(
      accepts(
        itemUpdated(
          subagentItem({
            ...inherited,
            threadId: ThreadId.make("thread:other"),
            status: "running",
          }),
        ),
        identity,
        afterRunning,
      ),
    );
    assert.isFalse(
      accepts(
        itemUpdated(reasoningItem({ ...inherited, status: "running" })),
        identity,
        afterRunning,
      ),
    );

    const [nodeAccepted, afterNode] = route(
      nodeCompleted(`node:${itemId}`),
      identity,
      afterRunning,
    );
    assert.isTrue(nodeAccepted, "the item's node must not stay running after the item ends");
    assert.isFalse(accepts(nodeCompleted("node:unlisted"), identity, afterRunning));
    const otherRun = RunId.make("run:inherited:other");
    assert.isFalse(accepts(nodeCompleted(`node:${itemId}`, otherRun), identity, afterRunning));

    const [terminalAccepted, afterTerminal] = route(
      itemUpdated(subagentItem({ ...inherited, status: "completed" })),
      identity,
      afterNode,
    );
    assert.isTrue(terminalAccepted);
    assert.isFalse(
      accepts(running, identity, afterTerminal),
      "a nonterminal replay must not resurrect an inherited terminal",
    );
  });

  it("routes an earlier run's plan rows to this thread's active root turn only", () => {
    const identity = identityFor("earlier-plan");
    const prior = RunId.make("run:earlier-plan:prior");
    const rootTurnId = ProviderTurnId.make("provider-turn:earlier-plan");
    const active = makeProviderEventRoutingState({ identity, providerTurnId: rootTurnId });
    const ended = route(rootTerminal(identity, rootTurnId), identity, active)[1];
    const row: Pick<OrchestrationV2TurnItem, "threadId" | "status"> & { readonly runId: RunId } = {
      threadId: identity.threadId,
      runId: prior,
      status: "running",
    };
    const planRow = itemUpdated(todoItem({ ...row, id: TurnItemId.make("turn-item:plan") }));
    const ordinaryRow = itemUpdated(
      reasoningItem({ ...row, id: TurnItemId.make("turn-item:tool") }),
    );
    const plan = (threadId: ThreadId): Event => ({
      type: "plan.updated",
      driver,
      plan: {
        id: PlanId.make("plan:earlier"),
        threadId,
        runId: prior,
        nodeId: NodeId.make("node:earlier-plan"),
        status: "active",
        kind: "todo_list",
        steps: [],
      },
    });

    assert.isTrue(accepts(planRow, identity, active));
    assert.isTrue(accepts(plan(identity.threadId), identity, active));
    assert.isFalse(accepts(plan(ThreadId.make("thread:earlier-plan:other")), identity, active));
    assert.isFalse(accepts(ordinaryRow, identity, active));
    assert.isFalse(accepts(planRow, identity, ended));
    assert.isFalse(accepts(plan(identity.threadId), identity, ended));
  });

  it("selects only live background items from non-completed settled prior runs", () => {
    const threadId = ThreadId.make("thread:selection");
    const otherThreadId = ThreadId.make("thread:selection:other");
    const providerThreadId = ProviderThreadId.make("provider-thread:selection");
    const run = (
      key: string,
      ordinal: number,
      status: OrchestrationV2Run["status"],
      runThreadId = threadId,
    ): OrchestrationV2Run => ({
      id: RunId.make(`run:selection:${key}`),
      threadId: runThreadId,
      ordinal,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      providerThreadId,
      userMessageId: MessageId.make(`message:selection:${key}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at,
      startedAt: at,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    });
    const interrupted = run("interrupted", 1, "interrupted");
    const failed = run("failed", 2, "failed");
    const cancelled = run("cancelled", 3, "cancelled");
    const completed = run("completed", 4, "completed");
    const rolledBack = run("rolled-back", 5, "rolled_back");
    const item = (
      key: string,
      runId: RunId,
      status: OrchestrationV2TurnItem["status"] = "running",
      overrides: {
        readonly threadId?: ThreadId;
        readonly providerThreadId?: ProviderThreadId;
      } = {},
    ) =>
      subagentItem({
        id: TurnItemId.make(`turn-item:selection:${key}`),
        threadId: overrides.threadId ?? threadId,
        runId,
        status,
        providerThreadId: overrides.providerThreadId ?? providerThreadId,
      });

    const selected = selectInheritedBackgroundTurnItems({
      threadId,
      currentProviderThreadId: providerThreadId,
      currentRunOrdinal: 6,
      runs: [
        interrupted,
        failed,
        cancelled,
        completed,
        rolledBack,
        run("current", 6, "running"),
        run("other", 1, "interrupted", otherThreadId),
      ],
      turnItems: [
        item("live", interrupted.id),
        item("failed", failed.id),
        item("cancelled", cancelled.id),
        item("completed-run", completed.id),
        item("terminal", interrupted.id, "completed"),
        reasoningItem({
          id: TurnItemId.make("turn-item:selection:ordinary"),
          threadId,
          runId: interrupted.id,
          status: "running",
          providerThreadId,
        }),
        item("rolled-back", rolledBack.id),
        item("other-thread", interrupted.id, "running", { threadId: otherThreadId }),
        item("foreign-provider", interrupted.id, "running", {
          providerThreadId: ProviderThreadId.make("provider-thread:selection:foreign"),
        }),
      ],
    });

    assert.deepEqual(selected, [
      {
        id: TurnItemId.make("turn-item:selection:live"),
        runId: interrupted.id,
        nodeId: NodeId.make("node:turn-item:selection:live"),
      },
      {
        id: TurnItemId.make("turn-item:selection:failed"),
        runId: failed.id,
        nodeId: NodeId.make("node:turn-item:selection:failed"),
      },
      {
        id: TurnItemId.make("turn-item:selection:cancelled"),
        runId: cancelled.id,
        nodeId: NodeId.make("node:turn-item:selection:cancelled"),
      },
    ]);
  });
});
