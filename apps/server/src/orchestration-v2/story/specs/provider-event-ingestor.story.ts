import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Provider Event Ingestion", () => {
  const story = Story.make({ name: "provider-event-ingestor" });

  it.effect("bounds stored tool output without losing failures or the command tail", () => {
    const thread = Thread.ref("oversized-output");
    const big = "x".repeat(400_000);
    return story(
      Story.runningTurn(thread, "read the log"),
      Story.emit(
        Provider.turnItem(thread, {
          id: "command",
          type: "command_execution",
          status: "completed",
          input: "cat big.log",
          output: "command not found: tsc\n" + big + "\nTAIL",
        }),
      ),
      Story.emit(
        Provider.turnItem(thread, {
          id: "tool",
          type: "dynamic_tool",
          status: "completed",
          toolName: "mcp__logs__read",
          input: {},
          output: {
            isError: true,
            content: [{ type: "text", text: '"'.repeat(400_000) }],
            structuredContent: { threadId: "useful-project-thread" },
          },
        }),
      ),
      Story.projection(thread, ({ turnItems }) => {
        const command = turnItems.find((item) => item.type === "command_execution");
        assert.equal(command?.output, (big + "\nTAIL").slice(-256 * 1024));
        assert.isTrue(command?.outputIndicatesFailure);
        const tool = turnItems.find((item) => item.type === "dynamic_tool");
        assert.deepEqual(compactDynamicToolOutput(tool?.output), {
          isError: true,
          threadId: "useful-project-thread",
        });
        assert.isAtMost(Buffer.byteLength(JSON.stringify(tool?.output)), 256 * 1024);
      }),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("shows a failed turn as one error item with the provider's last retry", () => {
    const t1 = Thread.ref("failed-terminal");
    return story(
      Story.runningTurn(t1, "think harder"),
      // The provider retries for a while before giving up.
      Story.advance("10 seconds"),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "Invalid reasoning effort.",
          class: "validation_error",
          code: "invalid_request",
          retry: { attempt: 3, maxAttempts: 3, retryDelayMs: 2_000, startedMsAgo: 5_000 },
        }),
      ),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        const errors = p.visibleTurnItems.flatMap(({ item }) =>
          item.type === "error" ? [item] : [],
        );
        assert.lengthOf(errors, 1);
        const [error] = errors;
        assert.equal(error?.failure.message, "Invalid reasoning effort.");
        assert.equal(error?.failure.code, "invalid_request");
        assert.deepEqual(error?.retry, { attempt: 3, maxAttempts: 3, retryDelayMs: 2_000 });
        // The error row starts when the provider began retrying, not when it gave up.
        const startedAt = error?.startedAt;
        const completedAt = error?.completedAt;
        assert.isTrue(startedAt != null && completedAt != null);
        if (startedAt == null || completedAt == null) return;
        assert.equal(
          DateTime.toEpochMillis(completedAt) - DateTime.toEpochMillis(startedAt),
          5_000,
        );
      }),
    );
  });

  it.effect(
    "cancels a turn's open live question when the turn ends, but not a message-mode one",
    () => {
      const t1 = Thread.ref("questions-at-turn-end");
      return story(
        Story.runningTurn(t1, "ask me things"),
        Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),
        Story.emit(Provider.userInputRequest(t1, { id: "q-message", responseMode: "message" })),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
        Story.projection(t1, (p) => {
          const status = (id: string) =>
            p.runtimeRequests.find((request) => request.id === id)?.status;
          // The provider reported only turn.terminal; the server ended the stored provider turn from it.
          assert.equal(p.providerTurns[0]?.status, "completed");
          assert.isNotNull(p.providerTurns[0]?.completedAt);
          // Only the provider process could answer the live question, and its turn is gone.
          assert.equal(status("q-live"), "cancelled");
          // A message-mode question is answered by the next user message, so it stays open.
          assert.equal(status("q-message"), "pending");
        }),
      );
    },
  );

  it.effect("settles a failed run's background command when a later run reports it", () => {
    const t1 = Thread.ref("inherited-background-command");
    return story(
      Story.runningTurn(t1, "start a long build"),
      Story.emit(Provider.commandItem(t1, { id: "bg-build", command: "sleep 60" })),
      // The root turn fails while its background command keeps running.
      Story.emit(Provider.turnFailed(t1, { message: "root failed", childTurnsContinue: true })),
      Story.projection(t1, (p) =>
        assert.equal(p.turnItems.find((item) => item.id === "bg-build")?.status, "running"),
      ),
      Story.when(Thread.send(t1, "check on it")),
      Story.turnStarts(t1, "check on it"),
      // The provider reports the earlier run's command finishing during the new run.
      Story.emit(
        Provider.fromPreviousTurn(
          Provider.commandItem(t1, { id: "bg-build", command: "sleep 60", status: "completed" }),
        ),
      ),
      Story.projection(t1, (p) => {
        const build = p.turnItems.find((item) => item.id === "bg-build");
        assert.equal(build?.status, "completed");
        assert.equal(build?.runId, p.runs[0]?.id);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
    );
  });

  it.effect(
    "updates a native workflow member's title and model without recreating the saved thread",
    () => {
      const parent = Thread.ref("workflow-metadata-parent");
      const coordinator = Thread.ref("workflow-metadata-coordinator");
      const member = Thread.ref("workflow-metadata-member");
      const codex = ProviderInstanceId.make("codex");
      return story(
        Story.runningTurn(parent, "run a review workflow"),
        Story.emit(
          Provider.nativeChild(parent, {
            child: coordinator,
            status: "running",
            members: [member],
          }),
        ),
        Story.emit(
          Provider.nativeGrandchild(parent, {
            parent: coordinator,
            child: member,
            title: "Inspect checkout",
          }),
        ),
        // The user archives the member while the workflow still reports it.
        Story.when(Thread.archive(member)),
        Story.emit(
          Provider.nativeGrandchild(parent, {
            parent: coordinator,
            child: member,
            title: "Review checkout",
          }),
        ),
        Story.emit(
          Provider.nativeGrandchild(parent, {
            parent: coordinator,
            child: member,
            title: "Review checkout",
            modelSelection: { instanceId: codex, model: "gpt-6.1-sol" },
          }),
        ),
        // Reporting the same metadata again stores nothing.
        Story.emit(
          Provider.noWait(
            Provider.nativeGrandchild(parent, {
              parent: coordinator,
              child: member,
              title: "Review checkout",
              modelSelection: { instanceId: codex, model: "gpt-6.1-sol" },
            }),
          ),
        ),
        Story.projection(member, (p) => {
          assert.equal(p.thread.title, "Review checkout");
          assert.equal(p.thread.modelSelection.model, "gpt-6.1-sol");
          assert.isNotNull(p.thread.archivedAt);
          assert.equal(p.thread.lineage.parentThreadId, coordinator);
        }),
        Story.events(member, (events) =>
          assert.deepEqual(
            events
              .map((event) => event.type)
              .filter((type) => type === "thread.created" || type === "thread.metadata-updated"),
            ["thread.created", "thread.metadata-updated", "thread.metadata-updated"],
          ),
        ),
        Story.emit(Provider.nativeChild(parent, { child: coordinator, status: "completed" })),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );
});
