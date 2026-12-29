import { assert, describe, it } from "@effect/vitest";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

describe("Spec: Thread Fork, Side Chats & Merge Back", () => {
  const story = Story.make({ name: "thread-fork", threadGroupsEnabled: true });

  it.effect(
    "resolves an idle fork with native Provider.forkThread on first dispatch and groups both threads",
    () => {
      const parent = Thread.ref("native-fork-parent");
      const child = Thread.ref("native-fork-child");
      return story(
        Story.runningTurn(parent, "initial exploration"),
        Story.emit(Provider.assistantMessage(parent, "Explored the repo")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, child, { title: "Branch experiment" })),
        Story.projection(parent, (p) => {
          assert.isNotNull(p.thread.group);
        }),
        Story.projection(child, (p) => {
          assert.isNotNull(p.thread.group);
        }),

        // First turn in the fork invokes native forkThread before startTurn.
        Story.when(Thread.send(child, "try alternative approach")),
        Story.call(Provider.forkThread, { threadId: child }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(child, "try alternative approach"),
        Story.emit(Provider.turnCompleted(child)),
        Story.runs(child, ["completed"]),
      );
    },
  );

  it.effect(
    "continues a portable fork with source history when the provider cannot fork natively",
    () => {
      const portableStory = Story.make({
        name: "portable-fork",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              threads: { canForkThread: false, canForkFromTurn: false },
            },
          },
        },
      });
      const parent = Thread.ref("portable-parent");
      const child = Thread.ref("portable-child");
      const side = Thread.ref("portable-side");
      return portableStory(
        Story.runningTurn(parent, "base context"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DISCOVERY_42")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, child, { title: "Portable fork" })),
        Story.when(Thread.send(child, "build on discovery")),

        // No Provider.forkThread call; startTurn carries the source thread's history inline and
        // points omitted items at the fork, which still shows them once the source is deleted.
        Story.turnStarts(
          child,
          /t3_thread_read\(\{threadId:"thread:portable-child"[\s\S]*PARENT_DISCOVERY_42[\s\S]*build on discovery/,
        ),
        Story.emit(Provider.turnCompleted(child)),
        Story.runs(child, ["completed"]),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "side question")),
        Story.turnStarts(
          side,
          /t3_thread_read\(\{threadId:"thread:portable-side"[\s\S]*PARENT_DISCOVERY_42[\s\S]*side question/,
        ),
      );
    },
  );

  it.effect("a side chat in a new fork lists every short command that fits its digest", () => {
    const parent = Thread.ref("side-digest-parent");
    const child = Thread.ref("side-digest-child");
    const side = Thread.ref("side-digest-side");
    return story(
      Story.runningTurn(parent, "run every step"),
      ...Array.from({ length: 257 }, (_, index) =>
        Story.emit(
          Provider.commandItem(parent, {
            id: `side-digest-${index}`,
            command: `step ${index}`,
            status: "completed",
          }),
        ),
      ),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, child, { title: "Fork" })),
      Story.when(Thread.send(child, "keep going")),
      Story.call(Provider.forkThread, { threadId: child }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(child, "keep going"),
      // The fork has no finished run yet, so the side chat reads what the fork inherited.
      Story.when(Thread.fork(child, side, { sideChat: true })),
      Story.when(Thread.send(side, "side question")),
      Story.turnStarts(side, /- Command: step 0\n[\s\S]*step 256\n[\s\S]*side question/),
    );
  });

  it.effect("leaves PR watching on the parent when a thread is forked", () => {
    const parent = Thread.ref("fork-pr-parent");
    const child = Thread.ref("fork-pr-child");
    return story(
      Story.when(Thread.create(parent)),
      Story.when(Thread.watchPr(parent, 99)),
      Story.when(Thread.send(parent, "work on PR")),
      Story.turnStarts(parent, "work on PR"),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, child, { title: "Fork without watch" })),
      Story.projection(parent, (p) => {
        const watched = (p.thread.pullRequests ?? []).filter((link) => link.watch !== undefined);
        assert.equal(watched.length, 1);
      }),
      Story.projection(child, (p) => {
        const watched = (p.thread.pullRequests ?? []).filter((link) => link.watch !== undefined);
        assert.deepEqual(watched, []);
      }),
    );
  });

  it.effect(
    "closes only unused side chats, cascades parent deletion, and refuses forks of deleted parents",
    () => {
      const parent = Thread.ref("side-chat-parent");
      const unused = Thread.ref("side-chat-unused");
      const used = Thread.ref("side-chat-used");
      const orphan = Thread.ref("side-chat-orphan");
      const fork = Thread.ref("side-chat-fork");
      return story(
        Story.runningTurn(parent, "parent work"),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, unused, { sideChat: true })),
        Story.when(Thread.fork(parent, used, { sideChat: true })),
        Story.when(Thread.send(used, "quick side question")),
        Story.call(Provider.forkThread, { threadId: used }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(used, /quick side question/),
        Story.emit(Provider.assistantMessage(used, "Side answer")),
        Story.emit(Provider.turnCompleted(used)),
        Story.when(Thread.fork(used, fork)),
        Story.projection(fork, (p) => {
          assert.deepInclude(p.thread.forkedFrom, { type: "run", threadId: used });
          assert.isTrue(p.visibleTurnItems.some((item) => item.sourceThreadId === used));
        }),

        // onlyIfUnused deletes the unused side chat and keeps the used one.
        Story.when(Thread.delete(unused, { onlyIfUnused: true })),
        Story.when(Thread.delete(used, { onlyIfUnused: true })),
        Story.projection(unused, (p) => assert.isNotNull(p.thread.deletedAt)),
        Story.projection(used, (p) => assert.isNull(p.thread.deletedAt)),

        // Deleting the parent cascades deletion to its side chats, unloads both threads, and refuses new forks.
        Story.when(Thread.delete(parent)),
        Story.call(Provider.unloadThread, { threadId: parent }),
        Story.succeed(Provider.unloadThread),
        Story.call(Provider.unloadThread, { threadId: used }),
        Story.succeed(Provider.unloadThread),
        Story.projection(used, (p) => assert.isNotNull(p.thread.deletedAt)),
        Story.projection(fork, (p) => assert.isNull(p.thread.deletedAt)),
        Story.when(Thread.fork(parent, orphan, { sideChat: true })),
        Story.rejected("OrchestratorDispatchError", /was deleted/),
      );
    },
  );

  it.effect(
    "archives and stops side chats when the parent archives, and restores only those on unarchive",
    () => {
      const parent = Thread.ref("archive-parent");
      const side = Thread.ref("archive-side");
      const archivedEarlier = Thread.ref("archive-earlier");
      return story(
        Story.runningTurn(parent, "parent work"),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.fork(parent, archivedEarlier, { sideChat: true })),
        Story.when(Thread.archive(archivedEarlier)),
        Story.advance("1 second"),

        Story.when(Thread.send(side, "long side run")),
        Story.call(Provider.forkThread, { threadId: side }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(side, /long side run/),
        Story.when(Thread.queue(side, "queued side follow-up")),

        // Archiving parent interrupts, cancels queued work, detaches sessions, and archives its active side chat.
        Story.when(Thread.archive(parent)),
        Story.call(Provider.interruptTurn, { threadId: side, requestRuntimeRestart: true }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(side)),
        Story.call(Provider.unloadThread, { threadId: parent }),
        Story.succeed(Provider.unloadThread),
        Story.call(Provider.unloadThread, { threadId: side }),
        Story.succeed(Provider.unloadThread),
        Story.projection(side, (p) => {
          assert.isNotNull(p.thread.archivedAt);
          assert.equal(p.runs[0]?.status, "interrupted");
          assert.equal(p.runs[1]?.status, "cancelled");
          assert.isEmpty(p.providerSessions);
        }),

        // Unarchiving parent restores the cascaded side chat without reopening one archived earlier.
        Story.when(Thread.unarchive(parent)),
        Story.projection(side, (p) => assert.isNull(p.thread.archivedAt)),
        Story.projection(archivedEarlier, (p) => assert.isNotNull(p.thread.archivedAt)),
      );
    },
  );

  it.effect(
    "merges a fork's delta back into the parent's next turn and refuses conflicting pending merges",
    () => {
      const parent = Thread.ref("merge-parent");
      const fork = Thread.ref("merge-fork");
      const sibling = Thread.ref("merge-sibling");
      return story(
        Story.runningTurn(parent, "start feature"),
        Story.emit(Provider.assistantMessage(parent, "Base implementation")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, fork, { title: "Spike A" })),
        Story.when(Thread.fork(parent, sibling, { title: "Spike B" })),
        Story.when(Thread.send(fork, "prototype optimization")),
        Story.call(Provider.forkThread, { threadId: fork }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(fork, "prototype optimization"),
        Story.emit(Provider.assistantMessage(fork, "FORK_BENCHMARK_2X_FASTER")),
        Story.emit(Provider.turnCompleted(fork)),

        Story.when(Thread.send(sibling, "second prototype")),
        Story.call(Provider.forkThread, { threadId: sibling }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(sibling, "second prototype"),
        Story.emit(Provider.assistantMessage(sibling, "SIBLING_RESULT")),
        Story.emit(Provider.turnCompleted(sibling)),

        // Queue fork's merge-back; a second sibling cannot merge until the pending transfer is consumed.
        Story.when(Thread.mergeBack(fork, parent)),
        Story.when(Thread.mergeBack(sibling, parent)),
        Story.rejected("OrchestratorDispatchError", /already has pending context/),

        // Parent's next turn consumes the merged delta once; subsequent turns do not re-inject it.
        Story.when(Thread.send(parent, "apply merged findings")),
        Story.turnStarts(parent, /FORK_BENCHMARK_2X_FASTER[\s\S]*apply merged findings/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(parent, "follow up without re-merge")),
        Story.turnStarts(parent, "follow up without re-merge"),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "sends a merged side chat again when its message is edited, and drops it when rewound past",
    () => {
      const parent = Thread.ref("merge-edit-parent");
      const side = Thread.ref("merge-edit-side");
      const rewindTo = (ordinal: number) => [
        Story.advance("1 second"),
        Story.when(Thread.rollback(parent, ordinal, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: parent }),
        Story.succeed(Provider.rollbackThread),
      ];
      const parentTurn = (text: string, seen: string | RegExp) => [
        Story.when(Thread.send(parent, text)),
        ...Story.turnStarts(parent, seen),
        Story.emit(Provider.turnCompleted(parent)),
      ];
      return story(
        ...Story.runningTurn(parent, "start feature"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "which cache?")),
        Story.call(Provider.forkThread, { threadId: side }),
        Story.succeed(Provider.forkThread),
        ...Story.turnStarts(side, /which cache\?$/),
        Story.emit(Provider.assistantMessage(side, "SIDE_RESULT")),
        Story.emit(Provider.turnCompleted(side)),
        Story.when(Thread.mergeBack(side, parent)),
        ...parentTurn("use it", /SIDE_RESULT[\s\S]*use it$/),

        ...rewindTo(1),
        ...parentTurn("use it, but smaller", /SIDE_RESULT[\s\S]*use it, but smaller$/),
        ...parentTurn("next", "next"),

        // A second edit, now two turns back, still sends it.
        ...rewindTo(1),
        ...parentTurn("use it once more", /SIDE_RESULT[\s\S]*use it once more$/),

        // A later edit after moving on must survive an unrelated historical rollback.
        ...parentTurn("next again", "next again"),
        ...rewindTo(1),
        ...parentTurn("third edit", /SIDE_RESULT[\s\S]*third edit$/),
        Story.projection(parent, (p) => {
          const mergeBacks = p.contextHandoffs.filter(
            (handoff) => handoff.strategy === "fork_delta_summary",
          );
          assert.lengthOf(mergeBacks, 1);
          const mergeBack = mergeBacks[0]!;
          const editedRun = p.runs.at(-1)!;
          assert.equal(mergeBack.targetRunId, editedRun.id);
          assert.equal(editedRun.contextHandoffId, mergeBack.id);
        }),

        // The replaced first message was written before the merge.
        ...rewindTo(0),
        ...parentTurn("start over", "start over"),
      );
    },
  );

  it.effect(
    "preserves a merged side chat when editing its consuming message, but drops it before the merge",
    () => {
      const parent = Thread.ref("merge-rewind-parent");
      const side = Thread.ref("merge-rewind-side");
      const rewindTo = (ordinal: number) => [
        Story.advance("1 second"),
        Story.when(Thread.rollback(parent, ordinal, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: parent }),
        Story.succeed(Provider.rollbackThread),
      ];
      const parentTurn = (text: string, seen: string | RegExp) => [
        Story.when(Thread.send(parent, text)),
        ...Story.turnStarts(parent, seen),
        Story.emit(Provider.turnCompleted(parent)),
      ];
      return story(
        ...Story.runningTurn(parent, "start feature"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "which cache?")),
        Story.call(Provider.forkThread, { threadId: side }),
        Story.succeed(Provider.forkThread),
        ...Story.turnStarts(side, /which cache\?$/),
        Story.emit(Provider.assistantMessage(side, "SIDE_RESULT")),
        Story.emit(Provider.turnCompleted(side)),

        ...parentTurn("discarded", "discarded"),
        ...rewindTo(1),
        ...parentTurn("replacement", "replacement"),
        Story.when(Thread.mergeBack(side, parent)),
        ...parentTurn("consume", /SIDE_RESULT[\s\S]*consume$/),

        // A plain edit of the consuming message keeps the merged side-chat result.
        ...rewindTo(3),
        ...parentTurn("replacement edit", /SIDE_RESULT[\s\S]*replacement edit$/),

        // Rewinding twice before the replacement that received the merge still drops that result.
        ...rewindTo(3),
        ...rewindTo(1),
        ...parentTurn("before merge", "before merge"),
      );
    },
  );

  it.effect("drops merged side-chat context when rewinding before the merge point", () => {
    const parent = Thread.ref("merge-before-point-parent");
    const side = Thread.ref("merge-before-point-side");
    return story(
      Story.runningTurn(parent, "base feature"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, side, { sideChat: true })),
      Story.when(Thread.send(side, "which cache?")),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(side, /which cache\?$/),
      Story.emit(Provider.assistantMessage(side, "SIDE_RESULT")),
      Story.emit(Provider.turnCompleted(side)),
      Story.when(Thread.mergeBack(side, parent)),
      Story.when(Thread.send(parent, "use it")),
      Story.turnStarts(parent, /SIDE_RESULT[\s\S]*use it$/),
      Story.emit(Provider.turnCompleted(parent)),

      // Rewind past the run that consumed the merge-back. The discarded side-chat result must not
      // be revived in a new conversation.
      Story.advance("1 second"),
      Story.when(Thread.rollback(parent, 0, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: parent }),
      Story.succeed(Provider.rollbackThread),
      Story.when(Thread.send(parent, "start over")),
      Story.turnStarts(parent, "start over"),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("does not revive a pending merge after rewinding before its source point", () => {
    const parent = Thread.ref("merge-pending-rewind-parent");
    const side = Thread.ref("merge-pending-rewind-side");
    return story(
      Story.runningTurn(parent, "base feature"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, side, { sideChat: true })),
      Story.when(Thread.send(side, "which cache?")),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(side, /which cache\?$/),
      Story.emit(Provider.assistantMessage(side, "SIDE_RESULT")),
      Story.emit(Provider.turnCompleted(side)),
      Story.when(Thread.send(parent, "intervening change")),
      Story.turnStarts(parent, "intervening change"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.mergeBack(side, parent)),

      // The merge is pending, but its source point is now discarded. A new turn must not consume
      // that pending side-chat result after the rewind, and must supersede it so queued turns work.
      Story.advance("1 second"),
      Story.when(Thread.rollback(parent, 0, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: parent }),
      Story.succeed(Provider.rollbackThread),
      Story.when(Thread.send(parent, "start over")),
      Story.turnStarts(parent, "start over"),
      Story.when(Thread.send(parent, "queued follow-up")),
      Story.projection(parent, (p) => {
        const mergeBacks = p.contextTransfers.filter((transfer) => transfer.type === "merge_back");
        assert.lengthOf(mergeBacks, 1);
        assert.equal(mergeBacks[0]?.status, "superseded");
      }),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, "queued follow-up"),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("delivers a side chat merged back after its fork base run was rolled back", () => {
    const parent = Thread.ref("merge-after-base-rollback-parent");
    const side = Thread.ref("merge-after-base-rollback-side");
    return story(
      Story.runningTurn(parent, "base feature"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, side, { sideChat: true })),
      Story.when(Thread.send(side, "which cache?")),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(side, /which cache\?$/),
      Story.emit(Provider.assistantMessage(side, "SIDE_RESULT")),
      Story.emit(Provider.turnCompleted(side)),

      // Rewind past the fork's base run and replace it before merging the side chat back.
      Story.advance("1 second"),
      Story.when(Thread.rollback(parent, 0, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: parent }),
      Story.succeed(Provider.rollbackThread),
      Story.when(Thread.send(parent, "replacement branch")),
      Story.turnStarts(parent, "replacement branch"),
      Story.emit(Provider.turnCompleted(parent)),

      Story.advance("1 second"),
      Story.when(Thread.mergeBack(side, parent)),
      Story.projection(parent, (p) => {
        const mergeBacks = p.contextTransfers.filter((transfer) => transfer.type === "merge_back");
        assert.lengthOf(mergeBacks, 1);
        assert.equal(mergeBacks[0]?.status, "pending");
      }),
      Story.when(Thread.send(parent, "use it")),
      Story.turnStarts(parent, /SIDE_RESULT[\s\S]*use it$/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        const mergeBacks = p.contextTransfers.filter((transfer) => transfer.type === "merge_back");
        assert.lengthOf(mergeBacks, 1);
        assert.equal(mergeBacks[0]?.status, "consumed");
      }),
    );
  });

  it.effect("does not revive an older merge when a different side chat is merged", () => {
    const parent = Thread.ref("merge-replacement-parent");
    const firstSide = Thread.ref("merge-replacement-first-side");
    const secondSide = Thread.ref("merge-replacement-second-side");
    return story(
      Story.runningTurn(parent, "base feature"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, firstSide, { sideChat: true })),
      Story.when(Thread.send(firstSide, "first cache?")),
      Story.call(Provider.forkThread, { threadId: firstSide }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(firstSide, /first cache\?$/),
      Story.emit(Provider.assistantMessage(firstSide, "FIRST_RESULT")),
      Story.emit(Provider.turnCompleted(firstSide)),
      Story.when(Thread.mergeBack(firstSide, parent)),
      Story.when(Thread.send(parent, "consume first")),
      Story.turnStarts(parent, /FIRST_RESULT[\s\S]*consume first$/),
      Story.emit(Provider.turnCompleted(parent)),

      Story.advance("1 second"),
      Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: parent }),
      Story.succeed(Provider.rollbackThread),
      Story.when(Thread.fork(parent, secondSide, { sideChat: true })),
      Story.when(Thread.send(secondSide, "second cache?")),
      Story.call(Provider.forkThread, { threadId: secondSide }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(secondSide, /second cache\?$/),
      Story.emit(Provider.assistantMessage(secondSide, "SECOND_RESULT")),
      Story.emit(Provider.turnCompleted(secondSide)),
      Story.when(Thread.mergeBack(secondSide, parent)),
      Story.when(Thread.send(parent, "consume second")),
      Story.turnStarts(parent, /SECOND_RESULT[\s\S]*consume second$/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        const mergeBacks = p.contextHandoffs.filter(
          (handoff) => handoff.strategy === "fork_delta_summary",
        );
        assert.lengthOf(mergeBacks, 2);
        const currentRun = p.runs.at(-1)!;
        assert.equal(currentRun.contextHandoffId, mergeBacks[1]!.id);
        assert.notEqual(mergeBacks[0]!.targetRunId, currentRun.id);
      }),
      Story.advance("1 second"),
      Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: parent }),
      Story.succeed(Provider.rollbackThread),
      Story.when(Thread.send(parent, "consume second edit")),
      Story.turnStarts(parent, /SECOND_RESULT[\s\S]*consume second edit$/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        const mergeBacks = p.contextHandoffs.filter(
          (handoff) => handoff.strategy === "fork_delta_summary",
        );
        assert.equal(mergeBacks[0]?.status, "superseded");
      }),
    );
  });

  it.effect("ignores an older rollback when editing a later merged side chat", () => {
    const parent = Thread.ref("merge-historical-rollback-parent");
    const side = Thread.ref("merge-historical-rollback-side");
    const rewindTo = (ordinal: number) => [
      Story.advance("1 second"),
      Story.when(Thread.rollback(parent, ordinal, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: parent }),
      Story.succeed(Provider.rollbackThread),
    ];
    return story(
      Story.runningTurn(parent, "first attempt"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "second attempt")),
      Story.turnStarts(parent, "second attempt"),
      Story.emit(Provider.turnCompleted(parent)),

      // This rollback predates the later side-chat merge and is unrelated to its edit.
      ...rewindTo(0),
      Story.when(Thread.send(parent, "replacement attempt")),
      Story.turnStarts(parent, "replacement attempt"),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, side, { sideChat: true })),
      Story.when(Thread.send(side, "which cache?")),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(side, /which cache\?$/),
      Story.emit(Provider.assistantMessage(side, "SIDE_RESULT")),
      Story.emit(Provider.turnCompleted(side)),
      Story.when(Thread.mergeBack(side, parent)),
      Story.when(Thread.send(parent, "use it")),
      Story.turnStarts(parent, /SIDE_RESULT[\s\S]*use it$/),
      Story.emit(Provider.turnCompleted(parent)),

      // Only the merge-consuming run is rewound, so editing it must retain the handoff despite the
      // older rollback still being present in the audit history.
      ...rewindTo(3),
      Story.when(Thread.send(parent, "use it, but smaller")),
      Story.turnStarts(parent, /SIDE_RESULT[\s\S]*use it, but smaller$/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "keeps a fork's inherited history visible after the source rolls back, and excludes turns rewound before the fork",
    () => {
      const source = Thread.ref("fork-rollback-source");
      const forkBeforeRollback = Thread.ref("fork-before-rollback");
      const forkAfterRollback = Thread.ref("fork-after-rollback");
      const visibleAssistantTexts = (
        items: ReadonlyArray<{ readonly item: { readonly type: string; readonly text?: string } }>,
      ) =>
        items.flatMap(({ item }) =>
          item.type === "assistant_message" && typeof item.text === "string" ? [item.text] : [],
        );
      return story(
        Story.runningTurn(source, "turn 1"),
        Story.emit(Provider.assistantMessage(source, "Keep me")),
        Story.emit(Provider.turnCompleted(source)),

        Story.when(Thread.send(source, "turn 2")),
        Story.turnStarts(source, "turn 2"),
        Story.emit(Provider.assistantMessage(source, "Will be rewound")),
        Story.emit(Provider.turnCompleted(source)),

        // Fork while turn 2 is still active on the source.
        Story.when(Thread.fork(source, forkBeforeRollback, { title: "Before rollback" })),
        Story.projection(forkBeforeRollback, (p) => {
          assert.deepEqual(visibleAssistantTexts(p.visibleTurnItems), [
            "Keep me",
            "Will be rewound",
          ]);
        }),

        // Rewind source back to turn 1. The earlier fork keeps turn 2; a later fork excludes it.
        Story.when(Thread.rollback(source, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: source }),
        Story.succeed(Provider.rollbackThread),

        Story.projection(source, (p) => {
          assert.deepEqual(visibleAssistantTexts(p.visibleTurnItems), ["Keep me"]);
        }),
        Story.projection(forkBeforeRollback, (p) => {
          assert.deepEqual(visibleAssistantTexts(p.visibleTurnItems), [
            "Keep me",
            "Will be rewound",
          ]);
        }),

        Story.when(Thread.fork(source, forkAfterRollback, { title: "After rollback" })),
        Story.projection(forkAfterRollback, (p) => {
          assert.deepEqual(visibleAssistantTexts(p.visibleTurnItems), ["Keep me"]);
        }),
      );
    },
  );
});

describe("Regressions: Fork Recovery", () => {
  const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const story = Story.make({
    name: "fork-regressions",
    defaultModel: codexModel,
    providers: { codex: { driver: "codex" } },
  });

  it.effect(
    "[#27709] falls back to a fresh session with source history when native forkThread fails",
    () => {
      const parent = Thread.ref("fork-fallback-parent");
      const child = Thread.ref("fork-fallback-child");
      return story(
        Story.runningTurn(parent, "gather requirements"),
        Story.emit(Provider.assistantMessage(parent, "REQUIREMENT_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, child, { title: "Resilient fork" })),
        Story.when(Thread.send(child, "implement alpha")),

        // Native fork fails across all retries because the source session is gone; server falls back with inline history.
        ...Array.from({ length: 4 }, () => [
          Story.call(Provider.forkThread, { threadId: child }),
          Story.fail(Provider.forkThread, Provider.forkError("native session expired")),
          Story.advance("1 second"),
        ]).flat(),
        Story.call(Provider.forkThread, { threadId: child }),
        Story.fail(Provider.forkThread, Provider.forkError("native session expired")),
        Story.turnStarts(child, /REQUIREMENT_ALPHA[\s\S]*implement alpha/),
        Story.emit(Provider.turnCompleted(child)),
        Story.runs(child, ["completed"]),
      );
    },
  );
});
