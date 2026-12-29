import { assert, describe, it } from "@effect/vitest";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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

  const rewindTo = (thread: ThreadId, ordinal: number) => [
    Story.advance("1 second"),
    Story.when(Thread.rollback(thread, ordinal, { restoreFiles: false })),
    Story.call(Provider.rollbackThread, { threadId: thread }),
    Story.succeed(Provider.rollbackThread),
  ];
  const fullTurn = (thread: ThreadId, text: string, seen: string | RegExp = text) => [
    Story.when(Thread.send(thread, text)),
    ...Story.turnStarts(thread, seen),
    Story.emit(Provider.turnCompleted(thread)),
  ];
  const answeredSideChat = (parent: ThreadId, side: ThreadId) => [
    Story.when(Thread.fork(parent, side, { sideChat: true })),
    Story.when(Thread.send(side, "which cache?")),
    Story.call(Provider.forkThread, { threadId: side }),
    Story.succeed(Provider.forkThread),
    ...Story.turnStarts(side, /which cache\?$/),
    Story.emit(Provider.assistantMessage(side, "SIDE_RESULT")),
    Story.emit(Provider.turnCompleted(side)),
  ];

  it.effect("sends a merged side chat again each time the message that used it is edited", () => {
    const parent = Thread.ref("merge-edit-parent");
    const side = Thread.ref("merge-edit-side");
    return story(
      ...Story.runningTurn(parent, "start feature"),
      Story.emit(Provider.turnCompleted(parent)),
      ...answeredSideChat(parent, side),
      // Turns discarded before the merge say nothing about it.
      ...fullTurn(parent, "discarded"),
      ...rewindTo(parent, 1),
      ...fullTurn(parent, "replacement"),
      Story.when(Thread.mergeBack(side, parent)),
      ...fullTurn(parent, "use it", /SIDE_RESULT[\s\S]*use it$/),

      ...rewindTo(parent, 3),
      ...fullTurn(parent, "use it, but smaller", /SIDE_RESULT[\s\S]*use it, but smaller$/),
      ...fullTurn(parent, "next"),
      ...rewindTo(parent, 3),
      ...fullTurn(parent, "use it once more", /SIDE_RESULT[\s\S]*use it once more$/),
      Story.projection(parent, (p) => {
        const editedRun = p.runs.at(-1)!;
        const rows = p.visibleTurnItems.filter(({ item }) => item.type === "handoff");
        assert.deepEqual(
          rows.map(({ item }) => item.runId),
          [editedRun.id],
        );
      }),

      // Two rewinds, the second one past the merge.
      ...rewindTo(parent, 3),
      ...rewindTo(parent, 1),
      ...fullTurn(parent, "before the merge"),
    );
  });

  it.effect("sends an edited merge again to a provider that keeps history in its session", () => {
    const injected: Array<string> = [];
    const injectingStory = Story.make({
      name: "merge-edit-injected",
      providers: {
        codex: {
          driver: "codex",
          onInjectHistory: ({ messages }) => {
            injected.push(messages.map((message) => message.text).join("\n"));
          },
        },
      },
    });
    const parent = Thread.ref("merge-injected-parent");
    const side = Thread.ref("merge-injected-side");
    return injectingStory(
      ...Story.runningTurn(parent, "start feature"),
      Story.emit(Provider.turnCompleted(parent)),
      ...answeredSideChat(parent, side),
      Story.when(Thread.mergeBack(side, parent)),
      ...fullTurn(parent, "use it"),
      ...rewindTo(parent, 1),
      ...fullTurn(parent, "use it, but smaller"),
      Story.projection(parent, () => {
        assert.lengthOf(
          injected.filter((text) => text.includes("SIDE_RESULT")),
          2,
        );
      }),
    );
  });

  it.effect(
    "drops a waiting merge when its base is rewound, and takes a new one after that",
    () => {
      const parent = Thread.ref("merge-waiting-parent");
      const side = Thread.ref("merge-waiting-side");
      const mergeStatuses = (expected: ReadonlyArray<string>) =>
        Story.projection(parent, (p) => {
          assert.deepEqual(
            p.contextTransfers.flatMap(({ type, status }) =>
              type === "merge_back" ? [status] : [],
            ),
            expected,
          );
        });
      return story(
        ...Story.runningTurn(parent, "base feature"),
        Story.emit(Provider.turnCompleted(parent)),
        ...answeredSideChat(parent, side),
        Story.when(Thread.mergeBack(side, parent)),
        ...rewindTo(parent, 0),
        mergeStatuses(["superseded"]),
        ...fullTurn(parent, "start over"),

        Story.when(Thread.mergeBack(side, parent)),
        mergeStatuses(["superseded", "pending"]),
        ...fullTurn(parent, "use it", /SIDE_RESULT[\s\S]*use it$/),
      );
    },
  );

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
