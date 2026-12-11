import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../../../config.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { Provider, Story, Thread } from "../Story.ts";
import type { ActionContext } from "../Step.ts";

const codex = ProviderInstanceId.make("codex");

/** The JSON of every event of `eventType` stored on `threadId`, as written to SQLite. */
const storedJson = (
  ctx: ActionContext,
  threadId: ThreadId,
  eventType: "turn-item.updated" | "node.updated" | "thread.metadata-updated",
) =>
  ctx.eventSink.stream({ threadId, eventType, throughSequence: Number.MAX_SAFE_INTEGER }).pipe(
    Stream.runCollect,
    Effect.map((stored) => stored.map(({ event }) => JSON.stringify(event))),
  );

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingestor-story-git-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real git worktree on `branch`, as T3 creates for a thread before renaming its branch. */
const makeWorktree = Effect.fn("ProviderEventIngestorRegressions.makeWorktree")(function* (
  branch: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "ingestor-story-worktree-" });
  const repo = `${directory}/repo`;
  const worktreePath = `${directory}/worktree`;
  yield* fs.makeDirectory(repo);
  const run = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({ operation: "ingestor-story", cwd, args: [...args] });
  yield* run(repo, ["init", "-b", "main"]);
  yield* run(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  yield* run(repo, ["worktree", "add", "-b", branch, worktreePath]);
  return { worktreePath, renameBranch: (to: string) => run(worktreePath, ["branch", "-m", to]) };
});

describe("Regressions: Provider Event Ingestion", () => {
  const story = Story.make({ name: "provider-event-ingestor-regressions" });

  it.effect("[PR #13839] rolls back the runs a provider rewound off its native thread", () => {
    const t1 = Thread.ref("native-rewind");
    const completedTurn = (text: string) => [
      Story.when(Thread.send(t1, text)),
      ...Story.turnStarts(t1, text),
      Story.emit(Provider.turnCompleted(t1)),
    ];
    return story(
      Story.when(Thread.create(t1)),
      completedTurn("kept"),
      completedTurn("abandoned"),
      completedTurn("also abandoned"),
      Story.when(Thread.send(t1, "/rewind")),
      Story.turnStarts(t1, "/rewind"),
      // The native session now only remembers the first turn.
      Story.emit(Provider.threadRewound(t1, { keepRuns: [1] })),
      Story.runs(t1, ["completed", "rolled_back", "rolled_back", "running"]),
      Story.projection(t1, (p) => {
        const checkpointOf = (ordinal: number) =>
          p.checkpoints.find((checkpoint) => checkpoint.runId === p.runs[ordinal - 1]?.id)?.status;
        assert.deepEqual([1, 2, 3].map(checkpointOf), ["ready", "stale", "stale"]);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "rolled_back", "rolled_back", "completed"]),
    );
  });

  it.effect(
    "[#16647] stores tool image bytes only where a tool-output-image asset serves them",
    () => {
      const t1 = Thread.ref("tool-image-bytes");
      const readBase64 = Buffer.alloc(30_000, 7).toString("base64");
      const screenshotBase64 = Buffer.alloc(20_000, 9).toString("base64");
      return story(
        Story.runningTurn(t1, "look at these"),
        Story.emit(
          Provider.turnItem(t1, {
            id: "read-image",
            type: "dynamic_tool",
            status: "completed",
            toolName: "Read",
            input: {},
            output: {
              type: "image",
              file: { base64: readBase64, type: "image/png", originalSize: 30_000 },
            },
          }),
        ),
        Story.emit(
          Provider.turnItem(t1, {
            id: "screenshot",
            type: "dynamic_tool",
            status: "completed",
            toolName: "mcp__t3-code__device_screenshot",
            input: {},
            output: {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: screenshotBase64 },
                },
              ],
            },
          }),
        ),
        Story.action("only the screenshot's bytes were stored", (ctx) =>
          storedJson(ctx, t1, "turn-item.updated").pipe(
            Effect.map((events) => {
              const json = events.join("\n");
              assert.isFalse(json.includes(readBase64));
              assert.isTrue(json.includes(screenshotBase64));
            }),
          ),
        ),
        Story.projection(t1, (p) => {
          const output = (id: string) => {
            const item = p.turnItems.find((candidate) => candidate.id === id);
            return item?.type === "dynamic_tool" ? item.output : null;
          };
          assert.deepEqual(output("read-image"), {
            type: "image",
            file: { type: "image/png", originalSize: 30_000, sizeBytes: 30_000 },
          });
          assert.deepEqual(toolOutputImages(output("screenshot")), [
            { mimeType: "image/png", data: screenshotBase64 },
          ]);
        }),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect.each([
    { name: "where it was queued", atPromptStart: false },
    { name: "after the answer when read at the next prompt", atPromptStart: true },
  ])("[PR #45978] keeps a late-read steer $name", ({ atPromptStart }) => {
    const t1 = Thread.ref(`late-steer-${atPromptStart ? "prompt-start" : "queued"}`);
    let queuedAt = -1;
    let answerAt = -1;
    const steerOf = (p: OrchestrationV2ThreadProjection) =>
      p.turnItems.find((item) => item.type === "user_message" && item.inputIntent === "steer");
    const answerOf = (p: OrchestrationV2ThreadProjection) =>
      p.turnItems.find((item) => item.id === "answer-before-steer");
    return story(
      Story.runningTurn(t1, "run the build"),
      Story.when(Thread.steer(t1, "Steer behind a command")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "Steer behind a command" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.projection(t1, (p) => {
        queuedAt = steerOf(p)?.ordinal ?? -1;
      }),
      // The answer to the original prompt lands while the steer waits behind a command.
      Story.emit(
        Provider.turnItem(t1, {
          id: "answer-before-steer",
          type: "assistant_message",
          status: "completed",
          messageId: MessageId.make("message:answer-before-steer"),
          text: "Answer to the original prompt.",
          streaming: false,
          phase: "final_answer",
        }),
      ),
      Story.projection(t1, (p) => {
        answerAt = answerOf(p)?.ordinal ?? -1;
        assert.isAbove(answerAt, queuedAt);
      }),
      Story.emit(
        Provider.steerUpdated(t1, {
          status: "completed",
          ...(atPromptStart ? { atPromptStart: true } : {}),
        }),
      ),
      Story.projection(t1, (p) => {
        const steer = steerOf(p);
        assert.equal(steer?.status, "completed");
        assert.equal(steer?.ordinal, atPromptStart ? answerAt + 1 : queuedAt);
      }),
      // A repeated read report moves nothing.
      Story.emit(
        Provider.noWait(
          Provider.steerUpdated(t1, {
            status: "completed",
            ...(atPromptStart ? { atPromptStart: true } : {}),
          }),
        ),
      ),
      Story.projection(t1, (p) =>
        assert.equal(steerOf(p)?.ordinal, atPromptStart ? answerAt + 1 : queuedAt),
      ),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("[PR #19316] stores a bounded copy of a large file-change diff", () => {
    const t1 = Thread.ref("large-diff");
    const largeDiff = `@@ -0,0 +1 @@\n${"+generated line\n".repeat(150_000)}`;
    const smallDiff = "@@ -1 +1 @@\n-old\n+new\n";
    return story(
      Story.runningTurn(t1, "generate a big file"),
      Story.emit(
        Provider.turnItem(t1, {
          id: "large-diff",
          type: "file_change",
          status: "completed",
          fileName: "src/generated.ts",
          diffStr: largeDiff,
        }),
      ),
      Story.emit(
        Provider.turnItem(t1, {
          id: "small-diff",
          type: "file_change",
          status: "completed",
          fileName: "src/generated.ts",
          diffStr: smallDiff,
        }),
      ),
      Story.action("the stored events stay small", (ctx) =>
        storedJson(ctx, t1, "turn-item.updated").pipe(
          Effect.map((events) => {
            assert.isAbove(largeDiff.length, 2_000_000);
            assert.isBelow(events.join("").length, 100_000);
          }),
        ),
      ),
      Story.projection(t1, (p) => {
        const diffOf = (id: string) => {
          const item = p.turnItems.find((candidate) => candidate.id === id);
          return item?.type === "file_change" ? item.diffStr : undefined;
        };
        const bounded = diffOf("large-diff") ?? "";
        assert.isBelow(bounded.length, 40_000);
        assert.isTrue(largeDiff.startsWith(bounded.split("\n…")[0] ?? "-"));
        assert.equal(diffOf("small-diff"), smallDiff);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("[PR #19429] stores nothing when an adapter repeats an unchanged node", () => {
    const t1 = Thread.ref("repeated-node");
    let before = -1;
    const countNodes = (label: string, check: (count: number) => void) =>
      Story.action(label, (ctx) =>
        storedJson(ctx, t1, "node.updated").pipe(Effect.map((events) => check(events.length))),
      );
    return story(
      Story.runningTurn(t1, "stream a reply"),
      countNodes("count stored node updates", (count) => {
        before = count;
      }),
      Story.emit(Provider.rootNodeRepeated(t1)),
      Story.emit(Provider.rootNodeRepeated(t1)),
      countNodes("no node update was stored", (count) => assert.equal(count, before)),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("[PR #39284] starting a native subagent records no failed projection read span", () => {
    const parent = Thread.ref("native-child-span");
    const child = Thread.ref("native-child-span-child");
    const failedSpans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (Exit.isFailure(exit)) failedSpans.push(span.name);
        };
        return span;
      },
    });
    return story(
      Story.runningTurn(parent, "spawn a helper"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.emit(Provider.nativeChild(parent, { child, status: "completed" })),
      Story.emit(Provider.turnCompleted(parent)),
      // A new child's existence check expects a miss; a failed span there reads as an error in Tempo.
      Story.action("no projection read span failed", () =>
        Effect.sync(() =>
          assert.deepEqual(
            failedSpans.filter((name) => name.startsWith("ProjectionStore")),
            [],
          ),
        ),
      ),
    ).pipe(Effect.withTracer(tracer));
  });

  it.effect.each([
    { name: "follows its parent's renamed branch", renamed: true },
    { name: "keeps a branch that needs no correction", renamed: false },
  ])("[PR #20079] a native subagent created in a worktree $name", ({ renamed }) =>
    Effect.gen(function* () {
      const parent = Thread.ref(`worktree-parent-${renamed ? "renamed" : "kept"}`);
      const child = Thread.ref(`worktree-child-${renamed ? "renamed" : "kept"}`);
      const branch = renamed ? "t3/abcd1234" : "child-feature";
      const worktree = yield* makeWorktree(branch);
      // T3 renamed the temporary branch before this child's creation committed.
      if (renamed) yield* worktree.renameBranch("generated-branch");
      return yield* story(
        Story.when(Thread.create(parent, { branch, worktreePath: worktree.worktreePath })),
        Story.when(Thread.send(parent, "spawn a helper")),
        Story.turnStarts(parent, "spawn a helper"),
        Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
        Story.projection(child, (p) => {
          assert.equal(p.thread.branch, renamed ? "generated-branch" : branch);
          assert.equal(p.thread.worktreePath, worktree.worktreePath);
        }),
        Story.action("the child's branch was corrected only when stale", (ctx) =>
          storedJson(ctx, child, "thread.metadata-updated").pipe(
            Effect.map((events) => assert.lengthOf(events, renamed ? 1 : 0)),
          ),
        ),
        Story.emit(Provider.nativeChild(parent, { child, status: "completed" })),
        Story.emit(Provider.turnCompleted(parent)),
      );
    }).pipe(Effect.provide(layerGit)),
  );

  it.effect(
    "[#27646] follows a mode the agent leaves without undoing newer thread settings",
    () => {
      const t1 = Thread.ref("agent-leaves-plan-mode");
      const planned = {
        instanceId: codex,
        model: "test-model",
        options: [{ id: "mode", value: "plan" }],
      };
      // Saved mid-turn: a newer model and effort the reporting turn never saw.
      const saved = {
        instanceId: codex,
        model: "gpt-6.1-sol",
        options: [
          { id: "effort", value: "high" },
          { id: "mode", value: "plan" },
        ],
      };
      return story(
        Story.when(Thread.create(t1, { modelSelection: planned })),
        Story.when(Thread.send(t1, "plan it, then build it")),
        Story.turnStarts(t1, "plan it, then build it"),
        Story.when(Thread.setModel(t1, saved)),
        Story.call(Provider.applyModelSelection, { threadId: t1, model: "gpt-6.1-sol" }),
        Story.succeed(Provider.applyModelSelection),
        Story.emit(Provider.optionChanged(t1, { id: "mode", from: "plan", to: "default" })),
        Story.projection(t1, (p) =>
          assert.deepEqual(p.thread.modelSelection, {
            ...saved,
            options: [
              { id: "effort", value: "high" },
              { id: "mode", value: "default" },
            ],
          }),
        ),
        // A stale report and one from another instance change nothing.
        Story.emit(
          Provider.noWait(Provider.optionChanged(t1, { id: "mode", from: "plan", to: "default" })),
        ),
        Story.emit(
          Provider.noWait(
            Provider.optionChanged(t1, {
              id: "mode",
              from: "default",
              to: "plan",
              instanceId: ProviderInstanceId.make("other-instance"),
            }),
          ),
        ),
        Story.projection(t1, (p) =>
          assert.deepEqual(
            p.thread.modelSelection.options?.find((option) => option.id === "mode")?.value,
            "default",
          ),
        ),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("[PR #14994] shows the model a native subagent's agent file picks", () => {
    const parent = Thread.ref("native-child-model");
    const child = Thread.ref("native-child-model-child");
    return story(
      Story.runningTurn(parent, "review the design"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.emit(Provider.nativeChild(parent, { child, status: "running", model: "gpt-6.1-sol" })),
      Story.projection(child, (p) =>
        assert.deepEqual(p.thread.modelSelection, { instanceId: codex, model: "gpt-6.1-sol" }),
      ),
      Story.emit(
        Provider.nativeChild(parent, { child, status: "completed", model: "gpt-6.1-sol" }),
      ),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("[PR #17496] shows the reasoning effort a native subagent runs at", () => {
    const parent = Thread.ref("native-child-effort");
    const child = Thread.ref("native-child-effort-child");
    const reported = {
      instanceId: codex,
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "low" }],
    };
    return story(
      Story.runningTurn(parent, "review the design"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.emit(
        Provider.nativeChild(parent, {
          child,
          status: "running",
          model: "gpt-6.1-sol",
          modelSelection: reported,
        }),
      ),
      Story.projection(child, (p) => assert.deepEqual(p.thread.modelSelection, reported)),
      // A later report that only names the model keeps the reported effort.
      Story.emit(
        Provider.nativeChild(parent, { child, status: "completed", model: "gpt-6.1-sol" }),
      ),
      Story.projection(child, (p) => assert.deepEqual(p.thread.modelSelection, reported)),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "[#37286] keeps a background subagent's question open past its parent's turn end",
    () => {
      const t1 = Thread.ref("retained-question");
      return story(
        Story.runningTurn(t1, "delegate in the background"),
        Story.emit(Provider.userInputRequest(t1, { id: "q-child" })),
        Story.emit(Provider.userInputRequest(t1, { id: "q-own" })),
        Story.emit(Provider.turnCompleted(t1, { retainRequests: ["q-child"] })),
        Story.projection(t1, (p) => {
          const status = (id: string) =>
            p.runtimeRequests.find((request) => request.id === id)?.status;
          assert.equal(status("q-child"), "pending");
          assert.equal(status("q-own"), "cancelled");
        }),
      );
    },
  );
});
