import { describe, expect, it } from "@effect/vitest";
import {
  NodeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DesktopApprovalStatus,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PolicyCheckpoint from "./PolicyCheckpoint.ts";
import * as VanatorStore from "./VanatorStore.ts";

const THREAD_ID = ThreadId.make("thread-desktop-1");
const RUN_ID = RunId.make("run-desktop-1");
const NODE_ID = NodeId.make("node-desktop-1");
const OPENCODE_PROVIDER = ProviderInstanceId.make("opencode-default");

interface RecordedCard {
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly tool: string;
  readonly mode?: string;
  readonly summary: string;
  readonly targetProcess?: string;
  readonly floorRule?: string;
  readonly level: "read" | "write" | "execute" | "full";
  readonly approvalStatus: OrchestrationV2DesktopApprovalStatus;
}

const makeHarness = Effect.gen(function* () {
  const now = DateTime.makeUnsafe("2026-12-08T12:00:00.000Z");
  const pendingSignal = yield* Deferred.make<RecordedCard>();
  const dispatched = yield* Ref.make<ReadonlyArray<RecordedCard>>([]);
  const cards = yield* Ref.make<ReadonlyMap<string, OrchestrationV2TurnItem>>(new Map());
  const runState = yield* Ref.make<Pick<OrchestrationV2Run, "id" | "status" | "rootNodeId">>({
    id: RUN_ID,
    status: "running",
    rootNodeId: NODE_ID,
  });

  const sqlLayer = Layer.mergeAll(
    NodeSqliteClient.layer({ filename: ":memory:" }),
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
  );

  const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: (command) => {
      if (command.type !== "desktop_approval_request.record") {
        return Effect.die(`Unexpected command: ${command.type}`);
      }
      const entry: RecordedCard = {
        turnItemId: command.turnItemId,
        tool: command.tool,
        ...(command.mode === undefined ? {} : { mode: command.mode }),
        summary: command.summary,
        ...(command.targetProcess === undefined ? {} : { targetProcess: command.targetProcess }),
        ...(command.floorRule === undefined ? {} : { floorRule: command.floorRule }),
        level: command.level,
        approvalStatus: command.approvalStatus,
      };
      return Effect.gen(function* () {
        yield* Ref.update(dispatched, (list) => [...list, entry]);
        yield* Ref.update(cards, (map) => {
          const next = new Map(map);
          const existing = next.get(command.turnItemId);
          if (
            existing?.type === "desktop_approval_request" &&
            existing.approvalStatus !== "pending"
          ) {
            return next;
          }
          const item: OrchestrationV2TurnItem = {
            id: command.turnItemId,
            threadId: command.threadId,
            runId: command.runId,
            nodeId: command.nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status:
              command.approvalStatus === "pending"
                ? "waiting"
                : command.approvalStatus === "approved"
                  ? "completed"
                  : "cancelled",
            title:
              command.targetProcess === undefined
                ? command.tool
                : `${command.tool} on ${command.targetProcess}`,
            startedAt: now,
            completedAt: command.approvalStatus === "pending" ? null : now,
            updatedAt: now,
            type: "desktop_approval_request",
            tool: command.tool,
            ...(command.mode === undefined ? {} : { mode: command.mode }),
            summary: command.summary,
            ...(command.targetProcess === undefined
              ? {}
              : { targetProcess: command.targetProcess }),
            ...(command.floorRule === undefined ? {} : { floorRule: command.floorRule }),
            level: command.level,
            approvalStatus: command.approvalStatus,
          };
          next.set(command.turnItemId, item);
          return next;
        });
        if (command.approvalStatus === "pending") {
          yield* Deferred.succeed(pendingSignal, entry);
        }
        return {} as never;
      });
    },
    getThreadRecords: () =>
      Effect.gen(function* () {
        const currentRun = yield* Ref.get(runState);
        const currentCards = yield* Ref.get(cards);
        return {
          runs: [currentRun],
          turnItems: [...currentCards.values()],
        } as never;
      }),
  });

  const vanatorStoreLayer = Layer.effect(VanatorStore.VanatorStore, VanatorStore.make);
  const fullLayer = PolicyCheckpoint.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(threadManagementLayer, vanatorStoreLayer)),
    Layer.provideMerge(sqlLayer),
  );

  return { fullLayer, pendingSignal, dispatched, runState };
});

describe("PolicyCheckpoint", () => {
  it.effect("allows observe calls at default read level without raising a card and audits", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
        const store = yield* VanatorStore.VanatorStore;
        const sql = yield* SqlClient.SqlClient;

        const result = yield* checkpoint.authorize({
          threadId: THREAD_ID,
          runId: RUN_ID,
          nodeId: NODE_ID,
          tool: "Snapshot",
          args: { use_vision: false },
        });

        expect(result.allowed).toBe(true);
        expect(yield* Ref.get(harness.dispatched)).toEqual([]);
        expect(yield* store.verifyChain).toEqual(Option.none());

        const rows = yield* sql<{
          readonly decision: string;
          readonly approver: string;
          readonly outcome: string;
        }>`SELECT decision, approver, outcome FROM desktop_actions`;
        expect(rows).toEqual([{ decision: "allow", approver: "policy", outcome: "allowed" }]);
      }).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "refuses excluded tools and shell launch_executable without raising a card and audits",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
          const store = yield* VanatorStore.VanatorStore;
          const sql = yield* SqlClient.SqlClient;

          const r1 = yield* checkpoint.authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "PowerShell",
            args: { command: "rm -rf /" },
          });
          const r2 = yield* checkpoint.authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "App",
            args: { mode: "launch_executable", executable: "C:\\Windows\\System32\\cmd.exe" },
          });

          expect(r1.allowed).toBe(false);
          expect(r2.allowed).toBe(false);
          expect(yield* Ref.get(harness.dispatched)).toEqual([]);
          expect(yield* store.verifyChain).toEqual(Option.none());

          const rows = yield* sql<{
            readonly tool: string;
            readonly decision: string;
            readonly approver: string;
            readonly outcome: string;
          }>`SELECT tool, decision, approver, outcome FROM desktop_actions ORDER BY id ASC`;
          expect(rows).toEqual([
            { tool: "PowerShell", decision: "refuse", approver: "policy", outcome: "refused" },
            { tool: "App", decision: "refuse", approver: "policy", outcome: "refused" },
          ]);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "asks on Type, never exposes typed text in card or DB, approves, and rejects second answer",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const typedSecret = "Hunter2-secret-passphrase";

        yield* Effect.gen(function* () {
          const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
          const store = yield* VanatorStore.VanatorStore;
          const sql = yield* SqlClient.SqlClient;

          const fiber = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              tool: "Type",
              args: { text: typedSecret },
              target: { processName: "notepad.exe" },
            })
            .pipe(Effect.forkChild);

          const card = yield* Deferred.await(harness.pendingSignal);
          expect(card.tool).toBe("Type");
          expect(card.targetProcess).toBe("notepad");
          expect(card.level).toBe("read");
          expect(card.summary).toContain(`${typedSecret.length} characters`);
          expect(card.summary).not.toContain(typedSecret);

          yield* checkpoint.answer({
            threadId: THREAD_ID,
            turnItemId: card.turnItemId,
            answer: "approve",
          });

          // Answering an already answered card must fail with already_answered.
          const secondAnswer = yield* checkpoint
            .answer({
              threadId: THREAD_ID,
              turnItemId: card.turnItemId,
              answer: "decline",
            })
            .pipe(Effect.flip);
          expect(secondAnswer.reason).toBe("already_answered");

          yield* TestClock.adjust(Duration.millis(250));
          const result = yield* Fiber.join(fiber);
          expect(result.allowed).toBe(true);
          expect(yield* store.verifyChain).toEqual(Option.none());

          const rows = yield* sql<Record<string, unknown>>`SELECT * FROM desktop_actions`;
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatchObject({
            tool: "Type",
            decision: "ask",
            approver: "user",
            outcome: "approved",
          });
          for (const value of Object.values(rows[0]!)) {
            if (typeof value === "string") {
              expect(value).not.toContain(typedSecret);
            }
          }
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("returns declined when user clicks decline and audits it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
        const sql = yield* SqlClient.SqlClient;

        const fiber = yield* checkpoint
          .authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "Click",
            args: { loc: [100, 200] },
            target: { processName: "notepad.exe" },
          })
          .pipe(Effect.forkChild);

        const card = yield* Deferred.await(harness.pendingSignal);
        yield* checkpoint.answer({
          threadId: THREAD_ID,
          turnItemId: card.turnItemId,
          answer: "decline",
        });
        yield* TestClock.adjust(Duration.millis(250));

        const result = yield* Fiber.join(fiber);
        expect(result.allowed).toBe(false);

        const rows = yield* sql<{ readonly approver: string; readonly outcome: string }>`
          SELECT approver, outcome FROM desktop_actions
        `;
        expect(rows).toEqual([{ approver: "user", outcome: "declined" }]);
      }).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "times out after 120s on TestClock, closes card as timed_out, declines, and audits",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
          const sql = yield* SqlClient.SqlClient;
          const finished = yield* Deferred.make<void>();

          const fiber = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              tool: "Click",
              args: { loc: [10, 20] },
              target: { processName: "notepad.exe" },
            })
            .pipe(
              Effect.tap(() => Deferred.succeed(finished, undefined)),
              Effect.forkChild,
            );

          yield* Deferred.await(harness.pendingSignal);
          yield* TestClock.adjust(
            Duration.millis(PolicyCheckpoint.DEFAULT_DESKTOP_APPROVAL_TIMEOUT_MS - 1),
          );
          expect(yield* Deferred.isDone(finished)).toBe(false);

          yield* TestClock.adjust(Duration.millis(1));
          const result = yield* Fiber.join(fiber);
          expect(result.allowed).toBe(false);

          const statuses = (yield* Ref.get(harness.dispatched)).map(
            (entry) => entry.approvalStatus,
          );
          expect(statuses).toEqual(["pending", "timed_out"]);

          const rows = yield* sql<{ readonly approver: string; readonly outcome: string }>`
          SELECT approver, outcome FROM desktop_actions
        `;
          expect(rows).toEqual([{ approver: "timeout", outcome: "timed_out" }]);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("cancels card and declines when the run ends before an answer", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
        const sql = yield* SqlClient.SqlClient;

        const fiber = yield* checkpoint
          .authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "Click",
            args: { loc: [5, 5] },
            target: { processName: "notepad.exe" },
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(harness.pendingSignal);
        yield* Ref.update(harness.runState, (run) => ({ ...run, status: "completed" as const }));
        yield* TestClock.adjust(Duration.millis(250));

        const result = yield* Fiber.join(fiber);
        expect(result.allowed).toBe(false);

        const statuses = (yield* Ref.get(harness.dispatched)).map((entry) => entry.approvalStatus);
        expect(statuses).toEqual(["pending", "cancelled"]);

        const rows = yield* sql<{ readonly approver: string; readonly outcome: string }>`
          SELECT approver, outcome FROM desktop_actions
        `;
        expect(rows).toEqual([{ approver: "none", outcome: "declined" }]);
      }).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("closes card as cancelled when the waiting fiber is interrupted", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;

        const fiber = yield* checkpoint
          .authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "Click",
            args: { loc: [1, 1] },
            target: { processName: "notepad.exe" },
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(harness.pendingSignal);
        yield* Fiber.interrupt(fiber);

        const statuses = (yield* Ref.get(harness.dispatched)).map((entry) => entry.approvalStatus);
        expect(statuses).toEqual(["pending", "cancelled"]);

        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly approver: string; readonly outcome: string }>`
          SELECT approver, outcome FROM desktop_actions
        `;
        expect(rows).toEqual([{ approver: "none", outcome: "declined" }]);
      }).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("cancels card and declines when a steering restart replaces the root node", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;

        const fiber = yield* checkpoint
          .authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "Click",
            args: { loc: [2, 2] },
            target: { processName: "notepad.exe" },
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(harness.pendingSignal);
        yield* Ref.update(harness.runState, (run) => ({
          ...run,
          rootNodeId: NodeId.make("node-desktop-steered"),
        }));
        yield* TestClock.adjust(Duration.millis(250));

        const result = yield* Fiber.join(fiber);
        expect(result.allowed).toBe(false);
        const statuses = (yield* Ref.get(harness.dispatched)).map((entry) => entry.approvalStatus);
        expect(statuses).toEqual(["pending", "cancelled"]);

        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly approver: string; readonly outcome: string }>`
          SELECT approver, outcome FROM desktop_actions
        `;
        expect(rows).toEqual([{ approver: "none", outcome: "declined" }]);
      }).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("names the executable on a launch_executable card", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
        const fiber = yield* checkpoint
          .authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "app",
            args: { mode: "launch_executable", executable: "C:\\Tools\\viewer.exe" },
          })
          .pipe(Effect.forkChild);

        const card = yield* Deferred.await(harness.pendingSignal);
        expect(card.summary).toContain("C:\\Tools\\viewer.exe");
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("names the resolved Start Menu launch target on the card", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
        const fiber = yield* checkpoint
          .authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "App",
            args: { mode: "launch", name: "notepad", app_id: "notepad-id" },
            target: { processName: "notepad.exe" },
            launchIdentity: "C:\\Windows\\system32\\notepad.exe",
          })
          .pipe(Effect.forkChild);

        const card = yield* Deferred.await(harness.pendingSignal);
        expect(card.summary).toContain("Launches: C:\\Windows\\system32\\notepad.exe");
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "raises and answers the server card for an OpenCode thread with no provider elicitation",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
          const sql = yield* SqlClient.SqlClient;

          const fiber = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              providerInstanceId: OPENCODE_PROVIDER,
              tool: "Clipboard",
              args: { mode: "get" },
            })
            .pipe(Effect.forkChild);

          const card = yield* Deferred.await(harness.pendingSignal);
          expect(card.tool).toBe("Clipboard");
          expect(card.mode).toBe("get");
          expect(card.floorRule).toBe("clipboard_read");

          yield* checkpoint.answer({
            threadId: THREAD_ID,
            turnItemId: card.turnItemId,
            answer: "approve",
          });
          yield* TestClock.adjust(Duration.millis(250));

          const result = yield* Fiber.join(fiber);
          expect(result.allowed).toBe(true);

          const rows = yield* sql<{
            readonly provider_instance_id: string | null;
            readonly floor_rule: string | null;
            readonly outcome: string;
          }>`SELECT provider_instance_id, floor_rule, outcome FROM desktop_actions`;
          expect(rows).toEqual([
            {
              provider_instance_id: OPENCODE_PROVIDER,
              floor_rule: "clipboard_read",
              outcome: "approved",
            },
          ]);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "resolves concurrent approval cards in one thread independently and rejects late answers",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
          const sql = yield* SqlClient.SqlClient;

          const fiberA = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              tool: "Click",
              args: { loc: [10, 10] },
              target: { processName: "notepad.exe" },
            })
            .pipe(Effect.forkChild);

          const fiberB = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              tool: "Click",
              args: { loc: [20, 20] },
              target: { processName: "calc.exe" },
            })
            .pipe(Effect.forkChild);

          yield* TestClock.adjust(Duration.millis(10));
          const pendingCards = (yield* Ref.get(harness.dispatched)).filter(
            (entry) => entry.approvalStatus === "pending",
          );
          expect(pendingCards).toHaveLength(2);
          const cardNotepad = pendingCards.find((card) => card.targetProcess === "notepad")!;
          const cardCalc = pendingCards.find((card) => card.targetProcess === "calc")!;
          expect(cardNotepad.turnItemId).not.toBe(cardCalc.turnItemId);

          // Decline card A and approve card B; each resolves independently.
          yield* checkpoint.answer({
            threadId: THREAD_ID,
            turnItemId: cardNotepad.turnItemId,
            answer: "decline",
          });
          yield* checkpoint.answer({
            threadId: THREAD_ID,
            turnItemId: cardCalc.turnItemId,
            answer: "approve",
          });
          yield* TestClock.adjust(Duration.millis(250));

          const [resultA, resultB] = yield* Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)]);
          expect(resultA.allowed).toBe(false);
          expect(resultB.allowed).toBe(true);

          // Late answer on a timed-out card fails with already_answered.
          const fiberTimeout = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              tool: "Click",
              args: { loc: [30, 30] },
              target: { processName: "mspaint.exe" },
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);

          yield* TestClock.adjust(Duration.millis(10));
          const paintCard = (yield* Ref.get(harness.dispatched)).find(
            (entry) => entry.targetProcess === "mspaint" && entry.approvalStatus === "pending",
          )!;
          yield* TestClock.adjust(Duration.millis(1_000));
          const timeoutRes = yield* Fiber.join(fiberTimeout);
          expect(timeoutRes.allowed).toBe(false);

          const lateAnswer = yield* checkpoint
            .answer({
              threadId: THREAD_ID,
              turnItemId: paintCard.turnItemId,
              answer: "approve",
            })
            .pipe(Effect.flip);
          expect(lateAnswer.reason).toBe("already_answered");

          const rows = yield* sql<{ readonly target_process: string; readonly outcome: string }>`
          SELECT target_process, outcome FROM desktop_actions ORDER BY id ASC
        `;
          expect(rows).toEqual([
            { target_process: "notepad", outcome: "declined" },
            { target_process: "calc", outcome: "approved" },
            { target_process: "mspaint", outcome: "timed_out" },
          ]);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "forceAsk turns allow into ask with the given floorRule, and keeps refuse unchanged",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
          const store = yield* VanatorStore.VanatorStore;
          const sql = yield* SqlClient.SqlClient;

          yield* store.setLevel(THREAD_ID, "write");
          yield* store.setAllowlist(["notepad"]);

          const forceAsk = {
            floorRule: "repeated_failure",
            reason: "Two desktop actions in a row failed; confirm before continuing.",
          } as const;

          // Without forceAsk, Click on allowlisted notepad at write is allow. With forceAsk it asks.
          const askFiber = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              tool: "Click",
              args: { loc: [10, 20] },
              target: { processName: "notepad.exe" },
              forceAsk,
            })
            .pipe(Effect.forkChild);

          const pendingCard = yield* Deferred.await(harness.pendingSignal);
          expect(pendingCard.floorRule).toBe("repeated_failure");
          expect(pendingCard.summary).toContain("Two desktop actions in a row failed");

          yield* checkpoint.answer({
            threadId: THREAD_ID,
            turnItemId: pendingCard.turnItemId,
            answer: "approve",
          });
          yield* TestClock.adjust(Duration.millis(250));
          expect((yield* Fiber.join(askFiber)).allowed).toBe(true);

          // Refuse stays refuse even when forceAsk is provided.
          const refused = yield* checkpoint.authorize({
            threadId: THREAD_ID,
            runId: RUN_ID,
            nodeId: NODE_ID,
            tool: "App",
            args: { mode: "launch_executable", executable: "powershell.exe" },
            forceAsk,
          });
          expect(refused.allowed).toBe(false);

          const rows = yield* sql<{
            readonly decision: string;
            readonly floor_rule: string | null;
            readonly outcome: string;
          }>`SELECT decision, floor_rule, outcome FROM desktop_actions ORDER BY id ASC`;
          expect(rows).toEqual([
            { decision: "ask", floor_rule: "repeated_failure", outcome: "approved" },
            { decision: "refuse", floor_rule: "shell_or_interpreter", outcome: "refused" },
          ]);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("forceAsk names unclassified tools' cards but never hides a stronger floor rule", () =>
    Effect.gen(function* () {
      const cases = [
        {
          tool: "preview_act",
          args: { site: "mail.google.com", action: "click" },
          target: { processName: "mail.google.com" },
          floorRule: "sensitive_origin",
          summary: "mail.google.com is a sensitive site",
        },
        {
          tool: "Type",
          args: { text: "hunter2" },
          target: { processName: "notepad.exe", isPassword: true },
          floorRule: "password_field",
          summary: "password field",
        },
      ] as const;
      for (const testCase of cases) {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
          const askFiber = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              tool: testCase.tool,
              args: testCase.args,
              target: testCase.target,
              forceAsk: {
                floorRule: testCase.tool === "Type" ? "repeated_failure" : "sensitive_origin",
                reason:
                  testCase.tool === "Type"
                    ? "Two desktop actions in a row failed; confirm before continuing."
                    : "mail.google.com is a sensitive site, so agent actions there need approval.",
              },
            })
            .pipe(Effect.forkChild);
          const pendingCard = yield* Deferred.await(harness.pendingSignal);
          expect(pendingCard.floorRule).toBe(testCase.floorRule);
          expect(pendingCard.summary).toContain(testCase.summary);
          yield* checkpoint.answer({
            threadId: THREAD_ID,
            turnItemId: pendingCard.turnItemId,
            answer: "decline",
          });
          yield* TestClock.adjust(Duration.millis(250));
          expect((yield* Fiber.join(askFiber)).allowed).toBe(false);
        }).pipe(Effect.provide(harness.fullLayer));
      }
    }),
  );

  it.effect(
    "files_trash asks even at full level and names the target paths in the card summary",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
          const store = yield* VanatorStore.VanatorStore;

          yield* store.setLevel(THREAD_ID, "full");

          const askFiber = yield* checkpoint
            .authorize({
              threadId: THREAD_ID,
              runId: RUN_ID,
              nodeId: NODE_ID,
              tool: "files_trash",
              args: { paths: ["C:\\temp\\old.log", "C:\\temp\\notes.txt"] },
            })
            .pipe(Effect.forkChild);

          const pendingCard = yield* Deferred.await(harness.pendingSignal);
          expect(pendingCard.floorRule).toBe("files_trash_outside_workspace");
          expect(pendingCard.summary).toContain("C:\\temp\\old.log");
          expect(pendingCard.summary).toContain("C:\\temp\\notes.txt");

          yield* checkpoint.answer({
            threadId: THREAD_ID,
            turnItemId: pendingCard.turnItemId,
            answer: "approve",
          });
          yield* TestClock.adjust(Duration.millis(250));
          expect((yield* Fiber.join(askFiber)).allowed).toBe(true);
        }).pipe(Effect.provide(harness.fullLayer));
      }),
  );
});
