import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../Story.ts";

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
        Story.call(Provider.forkThread, { targetThreadId: child }),
        Story.succeed(Provider.forkThread),
        Story.call(Provider.startTurn, { threadId: child, text: "try alternative approach" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(child)),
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
      return portableStory(
        Story.runningTurn(parent, "base context"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DISCOVERY_42")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, child, { title: "Portable fork" })),
        Story.when(Thread.send(child, "build on discovery")),

        // No Provider.forkThread call; startTurn carries the source thread's history inline.
        Story.call(Provider.startTurn, {
          threadId: child,
          text: /PARENT_DISCOVERY_42[\s\S]*build on discovery/,
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(child)),
        Story.emit(Provider.turnCompleted(child)),
        Story.runs(child, ["completed"]),
      );
    },
  );

  it.effect("leaves PR watching on the parent when a thread is forked", () => {
    const parent = Thread.ref("fork-pr-parent");
    const child = Thread.ref("fork-pr-child");
    return story(
      Story.given(
        Story.when(Thread.create(parent)),
        Story.when(Thread.watchPr(parent, 99)),
        Story.when(Thread.send(parent, "work on PR")),
        Story.call(Provider.startTurn, { threadId: parent, text: "work on PR" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(parent)),
        Story.emit(Provider.turnCompleted(parent)),
      ),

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
      return story(
        Story.runningTurn(parent, "parent work"),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, unused, { sideChat: true })),
        Story.when(Thread.fork(parent, used, { sideChat: true })),
        Story.when(Thread.send(used, "quick side question")),
        Story.call(Provider.forkThread, { targetThreadId: used }),
        Story.succeed(Provider.forkThread),
        Story.call(Provider.startTurn, { threadId: used, text: /quick side question/ }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(used)),
        Story.emit(Provider.turnCompleted(used)),

        // onlyIfUnused deletes the unused side chat and keeps the used one.
        Story.when(Thread.delete(unused, { onlyIfUnused: true })),
        Story.when(Thread.delete(used, { onlyIfUnused: true })),
        Story.projection(unused, (p) => assert.isNotNull(p.thread.deletedAt)),
        Story.projection(used, (p) => assert.isNull(p.thread.deletedAt)),

        // Deleting the parent cascades deletion to its side chats, unloads both threads, and refuses new forks.
        Story.when(Thread.delete(parent)),
        Story.call("unload-parent", Provider.unloadThread),
        Story.succeed("unload-parent", Provider.unloadThread),
        Story.call("unload-side", Provider.unloadThread),
        Story.succeed("unload-side", Provider.unloadThread),
        Story.projection(used, (p) => assert.isNotNull(p.thread.deletedAt)),
        Story.when(Thread.fork(parent, orphan, { sideChat: true })),
        Story.rejected("was deleted"),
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
        Story.call(Provider.forkThread, { targetThreadId: side }),
        Story.succeed(Provider.forkThread),
        Story.call(Provider.startTurn, { threadId: side, text: /long side run/ }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(side)),
        Story.when(Thread.queue(side, "queued side follow-up")),

        // Archiving parent interrupts, cancels queued work, detaches sessions, and archives its active side chat.
        Story.when(Thread.archive(parent)),
        Story.call(Provider.interruptTurn, { threadId: side }),
        Story.succeed(Provider.interruptTurn),
        Story.call("unload-parent", Provider.unloadThread),
        Story.succeed("unload-parent", Provider.unloadThread),
        Story.call("unload-side", Provider.unloadThread),
        Story.succeed("unload-side", Provider.unloadThread),
        Story.projection(side, (p) => {
          assert.isNotNull(p.thread.archivedAt);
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
        Story.call(Provider.forkThread, { targetThreadId: fork }),
        Story.succeed(Provider.forkThread),
        Story.call(Provider.startTurn, { threadId: fork, text: "prototype optimization" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(fork)),
        Story.emit(Provider.assistantMessage(fork, "FORK_BENCHMARK_2X_FASTER")),
        Story.emit(Provider.turnCompleted(fork)),

        Story.when(Thread.send(sibling, "second prototype")),
        Story.call(Provider.forkThread, { targetThreadId: sibling }),
        Story.succeed(Provider.forkThread),
        Story.call(Provider.startTurn, { threadId: sibling, text: "second prototype" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(sibling)),
        Story.emit(Provider.assistantMessage(sibling, "SIBLING_RESULT")),
        Story.emit(Provider.turnCompleted(sibling)),

        // Queue fork's merge-back; a second sibling cannot merge until the pending transfer is consumed.
        Story.when(Thread.mergeBack(fork, parent)),
        Story.when(Thread.mergeBack(sibling, parent)),
        Story.rejected("already has pending context"),

        // Parent's next turn consumes the merged delta once; subsequent turns do not re-inject it.
        Story.when(Thread.send(parent, "apply merged findings")),
        Story.call(Provider.startTurn, {
          threadId: parent,
          text: /FORK_BENCHMARK_2X_FASTER[\s\S]*apply merged findings/,
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(parent)),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(parent, "follow up without re-merge")),
        Story.call(Provider.startTurn, {
          threadId: parent,
          text: "follow up without re-merge",
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(parent)),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );
});
