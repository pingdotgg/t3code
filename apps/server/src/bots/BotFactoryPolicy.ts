import {
  BOT_DEFAULT_MAX_AUTONOMOUS_RUNS_PER_HOUR,
  BotOperationError,
  isRuntimeModeAbove,
  type BotId,
  type BotRecord,
  type ProjectId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export type BotMutationOrigin = "human_ui" | "human_thread" | "routine_run" | "bot_handoff";

export interface BotFactoryCaller {
  readonly origin: BotMutationOrigin;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly botId?: BotId | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly existingProjectIds: ReadonlySet<ProjectId>;
}

export interface BotFactoryRequestedGrants {
  readonly assignedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly routineProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly connectedAppIds?: ReadonlyArray<string> | undefined;
  readonly browserProfileId?: string | null | undefined;
  readonly defaultRuntimeMode?: RuntimeMode | null | undefined;
  readonly canCreateBots?: boolean | undefined;
}

/** Enforces the least-privilege grant lattice for factory bot creation/updates. */
export const validateFactoryGrants = Effect.fn("BotFactoryPolicy.validateFactoryGrants")(function* (
  caller: BotFactoryCaller,
  creator: Pick<
    BotRecord,
    "assignedProjectIds" | "connectedAppIds" | "browserProfileId" | "canCreateBots"
  > | null,
  grants: BotFactoryRequestedGrants,
  options?: { readonly isSelfUpdate?: boolean | undefined },
) {
  if (caller.origin === "routine_run" || caller.origin === "bot_handoff") {
    return yield* new BotOperationError({
      code: "policy_denied",
      message: "Autonomous routine runs and bot handoffs cannot create or modify bots.",
    });
  }

  if (creator !== null && options?.isSelfUpdate !== true && creator.canCreateBots !== true) {
    return yield* new BotOperationError({
      code: "policy_denied",
      message: "The calling bot does not have `canCreateBots` permission to create or modify bots.",
    });
  }

  if (grants.canCreateBots === true) {
    return yield* new BotOperationError({
      code: "policy_denied",
      message: "Factory creation cannot grant `canCreateBots`.",
    });
  }

  if (
    creator !== null &&
    creator.assignedProjectIds.length > 0 &&
    grants.assignedProjectIds !== undefined &&
    grants.assignedProjectIds.length === 0
  ) {
    return yield* new BotOperationError({
      code: "policy_denied",
      message: "A project-scoped bot cannot grant all-project access.",
    });
  }

  const projectIdsToCheck = [
    ...(grants.assignedProjectIds ?? []),
    ...(grants.routineProjectIds ?? []),
  ];
  for (const projectId of projectIdsToCheck) {
    if (!caller.existingProjectIds.has(projectId)) {
      return yield* new BotOperationError({
        code: "invalid_request",
        message: `Project ${projectId} does not exist.`,
      });
    }
    if (
      creator !== null &&
      creator.assignedProjectIds.length > 0 &&
      !creator.assignedProjectIds.includes(projectId)
    ) {
      return yield* new BotOperationError({
        code: "policy_denied",
        message: `Project ${projectId} is outside the creator bot's assigned projects.`,
      });
    }
  }

  const creatorApps = new Set(creator?.connectedAppIds ?? []);
  if (grants.connectedAppIds !== undefined) {
    for (const appId of grants.connectedAppIds) {
      if (!creatorApps.has(appId)) {
        return yield* new BotOperationError({
          code: "policy_denied",
          message: `Connected app ${appId} is outside the creator bot's grants. Grant it in the Bots UI.`,
        });
      }
    }
  }

  if (
    grants.browserProfileId !== undefined &&
    grants.browserProfileId !== null &&
    grants.browserProfileId !== creator?.browserProfileId
  ) {
    return yield* new BotOperationError({
      code: "policy_denied",
      message: "The requested browser profile is outside the creator bot's grants.",
    });
  }

  if (
    grants.defaultRuntimeMode !== undefined &&
    grants.defaultRuntimeMode !== null &&
    isRuntimeModeAbove(grants.defaultRuntimeMode, caller.runtimeMode)
  ) {
    return yield* new BotOperationError({
      code: "policy_denied",
      message: "The bot's default runtime mode cannot exceed the calling thread's runtime mode.",
    });
  }
});

/**
 * Human-only mutation guard for routines and webhooks: prevents scheduled runs
 * or bot-to-bot handoffs from mutating schedules or webhook endpoints.
 */
export const assertHumanInitiatedRoutineMutation = Effect.fn(
  "BotFactoryPolicy.assertHumanInitiatedRoutineMutation",
)(function* (origin: BotMutationOrigin) {
  if (origin === "routine_run" || origin === "bot_handoff") {
    return yield* new BotOperationError({
      code: "policy_denied",
      message: "Only human-initiated requests may create, modify, or delete bot routines.",
    });
  }
});

export interface AutonomousRunBudgetCheck {
  readonly botId: BotId;
  readonly runsInPastHour: number;
  readonly maxRunsPerHour?: number | undefined;
}

/**
 * Enforces the per-bot hourly autonomous run cap on scheduled routines and
 * bot-to-bot handoffs so runaway loops cannot burn user subscriptions.
 */
export const checkAutonomousRunBudget = Effect.fn("BotFactoryPolicy.checkAutonomousRunBudget")(
  function* (input: AutonomousRunBudgetCheck) {
    const limit = input.maxRunsPerHour ?? BOT_DEFAULT_MAX_AUTONOMOUS_RUNS_PER_HOUR;
    if (input.runsInPastHour >= limit) {
      return yield* new BotOperationError({
        code: "rate_limited",
        message: `Bot ${input.botId} reached its hourly autonomous run limit (${limit}/hour).`,
      });
    }
  },
);
