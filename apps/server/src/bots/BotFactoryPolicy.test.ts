import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  ProjectId,
  ThreadId,
  isRuntimeModeAbove,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  assertHumanInitiatedRoutineMutation,
  checkAutonomousRunBudget,
  validateFactoryGrants,
  type BotMutationOrigin,
} from "./BotFactoryPolicy.ts";

describe("BotFactoryPolicy capability lattice & guards", () => {
  it.effect(
    "rejects every privilege escalation across runtime modes, projects, apps, and origins",
    () =>
      Effect.gen(function* () {
        const modes: ReadonlyArray<RuntimeMode> = [
          "approval-required",
          "auto-accept-edits",
          "auto",
          "full-access",
        ];
        const p1 = ProjectId.make("proj-1");
        const p2 = ProjectId.make("proj-2");
        const pMissing = ProjectId.make("proj-missing");
        const existingProjectIds = new Set([p1, p2]);
        const creator = {
          assignedProjectIds: [p1],
          connectedAppIds: ["github"],
          browserProfileId: "profile-a",
          canCreateBots: true,
        };

        // Exhaustively test all (callerMode, requestedMode) pairs.
        for (const callerMode of modes) {
          for (const requestedMode of modes) {
            const exit = yield* Effect.exit(
              validateFactoryGrants(
                {
                  origin: "human_thread",
                  threadId: ThreadId.make("t-1"),
                  threadTitle: "Hatch",
                  runtimeMode: callerMode,
                  existingProjectIds,
                },
                creator,
                {
                  assignedProjectIds: [p1],
                  connectedAppIds: ["github"],
                  browserProfileId: "profile-a",
                  defaultRuntimeMode: requestedMode,
                },
              ),
            );
            if (isRuntimeModeAbove(requestedMode, callerMode)) {
              assert.isTrue(
                Exit.isFailure(exit),
                `Expected escalation ${requestedMode} > ${callerMode} to fail`,
              );
            } else {
              assert.isTrue(
                Exit.isSuccess(exit),
                `Expected allowed mode ${requestedMode} <= ${callerMode} to succeed`,
              );
            }
          }
        }

        // Reject autonomous origins (`routine_run`, `bot_handoff`).
        for (const origin of ["routine_run", "bot_handoff"] as const) {
          const exit = yield* Effect.exit(
            validateFactoryGrants(
              {
                origin,
                threadId: ThreadId.make("t-auto"),
                threadTitle: "Auto",
                runtimeMode: "full-access",
                existingProjectIds,
              },
              creator,
              {},
            ),
          );
          assert.isTrue(Exit.isFailure(exit));
        }

        // Reject unknown project, unheld project, unheld app, mismatched browser profile, canCreateBots, unheld routine project.
        const escalations = [
          { assignedProjectIds: [pMissing] },
          { assignedProjectIds: [p2] },
          { routineProjectIds: [p2] },
          { routineProjectIds: [pMissing] },
          { connectedAppIds: ["slack"] },
          { browserProfileId: "profile-b" },
          { canCreateBots: true },
        ];
        for (const badGrant of escalations) {
          const exit = yield* Effect.exit(
            validateFactoryGrants(
              {
                origin: "human_thread",
                threadId: ThreadId.make("t-1"),
                threadTitle: "Hatch",
                runtimeMode: "full-access",
                existingProjectIds,
              },
              creator,
              badGrant,
            ),
          );
          assert.isTrue(Exit.isFailure(exit), `Expected grant ${JSON.stringify(badGrant)} to fail`);
        }

        // B-01: Reject any creator bot without `canCreateBots: true`.
        for (const nonCreator of [
          { ...creator, canCreateBots: false },
          { ...creator, canCreateBots: undefined },
        ]) {
          const exit = yield* Effect.exit(
            validateFactoryGrants(
              {
                origin: "human_thread",
                threadId: ThreadId.make("t-1"),
                threadTitle: "Worker",
                runtimeMode: "full-access",
                existingProjectIds,
              },
              nonCreator,
              { assignedProjectIds: [p1] },
            ),
          );
          assert.isTrue(
            Exit.isFailure(exit),
            "Non-factory bot must not pass validateFactoryGrants",
          );
        }
      }),
  );

  it.effect("enforces human-only routine mutations and per-bot hourly autonomous run cap", () =>
    Effect.gen(function* () {
      const origins: ReadonlyArray<BotMutationOrigin> = [
        "human_ui",
        "human_thread",
        "routine_run",
        "bot_handoff",
      ];
      for (const origin of origins) {
        const exit = yield* Effect.exit(assertHumanInitiatedRoutineMutation(origin));
        if (origin === "human_ui" || origin === "human_thread") {
          assert.isTrue(Exit.isSuccess(exit));
        } else {
          assert.isTrue(Exit.isFailure(exit));
        }
      }

      const botId = BotId.make("bot-cap");
      assert.isTrue(
        Exit.isSuccess(
          yield* Effect.exit(
            checkAutonomousRunBudget({ botId, runsInPastHour: 29, maxRunsPerHour: 30 }),
          ),
        ),
      );
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(
            checkAutonomousRunBudget({ botId, runsInPastHour: 30, maxRunsPerHour: 30 }),
          ),
        ),
      );
    }),
  );
});
