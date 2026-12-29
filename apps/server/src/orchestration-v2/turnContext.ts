import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderGoal,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnChanges,
  OrchestrationV2TurnContext,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const instructionFiles = [
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  ".claude/CLAUDE.md",
  "GEMINI.md",
  ".github/copilot-instructions.md",
];

// Check metadata only. File contents stay out of history and off the wire.
const instructionStamp = Effect.fn("TurnContext.instructionStamp")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.forEach(
    instructionFiles,
    (file) =>
      fs.stat(path.join(cwd, file)).pipe(
        Effect.map((info) =>
          info.type === "File"
            ? [file, String(info.size), Option.getOrNull(info.mtime)?.getTime()]
            : null,
        ),
        Effect.orElseSucceed(() => null),
      ),
    { concurrency: 4 },
  );
});

export function goalState(
  goal: OrchestrationV2ProviderGoal | null | undefined,
): OrchestrationV2TurnContext["goal"] {
  return goal
    ? {
        status: goal.status,
        digest: canonicalJsonDigest([goal.objective, goal.startedAt, goal.tokenBudget]),
      }
    : null;
}

export function goalChanged(
  from: OrchestrationV2TurnContext["goal"],
  to: OrchestrationV2TurnContext["goal"],
) {
  return from?.status !== to?.status || from?.digest !== to?.digest;
}

export const captureTurnContext = Effect.fn("TurnContext.capture")(function* (input: {
  thread: OrchestrationV2AppThread;
  policy: ProviderAdapterRuntimePolicy;
  provider: ServerProvider | undefined;
  mcp: McpProviderSessionConfig | undefined;
  goal: OrchestrationV2ProviderGoal | null | undefined;
  window: number | undefined;
  feedback: string | undefined;
}) {
  const { thread, policy, provider, mcp } = input;
  const workspace = provider?.workspaceSnapshots?.find((row) => row.cwd === policy.cwd);
  const skills = workspace?.skills ?? provider?.skills;
  const stamp =
    policy.cwd === null
      ? undefined
      : yield* instructionStamp(policy.cwd).pipe(
          Effect.timeoutOption("150 millis"),
          Effect.map(Option.getOrUndefined),
        );
  const version =
    provider?.installedVersion === undefined ? provider?.version : provider.installedVersion;
  const tools = mcp
    ? [
        ...(mcp.browserToolsAvailable ? ["preview"] : []),
        ...[...(mcp.capabilities ?? [])].filter((id) => id !== "preview"),
        ...(mcp.tools?.servers ?? []).map((server) => "mcp:" + server.name),
        ...(mcp.tools?.disabledAgentMcpServers ?? []).map((name) => "off:" + name),
      ].sort()
    : undefined;
  const context: OrchestrationV2TurnContext = {
    branch: thread.branch,
    workspace: canonicalJsonDigest([
      thread.projectId,
      thread.worktreePath,
      policy.cwd,
      policy.workspace?.folders,
    ]),
    environment: mcp?.environmentId,
    instructions: stamp && canonicalJsonDigest([stamp, input.feedback]),
    skills:
      skills &&
      canonicalJsonDigest([
        skills
          .filter((skill) => skill.enabled)
          .map((skill) => skill.name)
          .sort(),
        mcp?.tools?.disabledSkills ?? [],
      ]),
    tools,
    version: version ?? undefined,
    window:
      input.window && input.window > 0 && Number.isSafeInteger(input.window)
        ? input.window
        : undefined,
    goal: goalState(input.goal),
  };
  return context;
});

export function previousTurn(
  runs: ReadonlyArray<OrchestrationV2Run>,
  attempts: ReadonlyArray<OrchestrationV2RunAttempt>,
  current: OrchestrationV2Run,
) {
  const byId = new Map(attempts.map((row) => [row.id, row]));
  let previous: OrchestrationV2Run | undefined;
  for (const run of runs) {
    if (
      run.id === current.id ||
      run.status === "rolled_back" ||
      !run.completedAt ||
      !run.activeAttemptId ||
      !byId.get(run.activeAttemptId)?.startedModes
    )
      continue;
    if (!previous || runRanAfter(run, previous)) previous = run;
  }
  if (!previous?.activeAttemptId) return undefined;
  const attempt = byId.get(previous.activeAttemptId);
  return attempt?.startedModes
    ? { run: previous, context: attempt.turnContext, modes: attempt.startedModes }
    : undefined;
}

function difference(left: readonly string[], right: readonly string[]) {
  const other = new Set(right);
  return left.filter((id) => !other.has(id));
}

export function turnChanges(
  previous: ReturnType<typeof previousTurn>,
  run: OrchestrationV2Run,
  modes: NonNullable<OrchestrationV2RunAttempt["startedModes"]>,
  to: OrchestrationV2TurnContext,
): OrchestrationV2TurnChanges | undefined {
  if (!previous) return undefined;
  const { context: from, modes: before } = previous;
  const modeChanges: OrchestrationV2TurnChanges = {
    ...(before.interactionMode !== modes.interactionMode && {
      interactionMode: [before.interactionMode, modes.interactionMode],
    }),
    ...(before.runtimeMode !== modes.runtimeMode && {
      runtimeMode: [before.runtimeMode, modes.runtimeMode],
    }),
  };
  if (!from) return Object.keys(modeChanges).length ? modeChanges : undefined;
  const changed = <T>(a: T | undefined, b: T | undefined) =>
    a !== undefined && b !== undefined && a !== b;
  const added = from.tools && to.tools ? difference(to.tools, from.tools) : [];
  const removed = from.tools && to.tools ? difference(from.tools, to.tools) : [];
  const enabled = [
    ...added.filter((id) => !id.startsWith("off:")),
    ...removed.filter((id) => id.startsWith("off:")),
  ];
  const disabled = [
    ...removed.filter((id) => !id.startsWith("off:")),
    ...added.filter((id) => id.startsWith("off:")),
  ];
  const source = previous.run.modelSelection;
  const target = run.modelSelection;
  const changes: OrchestrationV2TurnChanges = {
    ...modeChanges,
    ...(from.branch !== to.branch && { branch: [from.branch, to.branch] }),
    ...(from.workspace !== to.workspace && { workspace: true }),
    ...(changed(from.environment, to.environment) && { environment: true }),
    ...(changed(from.instructions, to.instructions) && { instructions: true }),
    ...(changed(from.skills, to.skills) && { skills: true }),
    ...(enabled.length && { enabledTools: enabled }),
    ...(disabled.length && { disabledTools: disabled }),
    ...(source.instanceId === target.instanceId &&
      from.version &&
      to.version &&
      from.version !== to.version && { version: [from.version, to.version] }),
    ...(from.window &&
      to.window &&
      from.window !== to.window && { window: [from.window, to.window] }),
    ...(goalChanged(from.goal, to.goal) && { goals: [to.goal?.status ?? null] }),
    ...(run.contextHandoffId &&
      !modelSelectionsEqual(
        { ...source, model: target.model, instanceId: target.instanceId },
        target,
      ) && { handoffOptions: { from: source, to: target } }),
  };
  return Object.keys(changes).length ? changes : undefined;
}

export function reportedTurnChanges(input: {
  requested: string;
  model: string | undefined;
  maxTokens: number | undefined;
  previousWindow: number | undefined;
  context: OrchestrationV2TurnContext;
  changes: OrchestrationV2TurnChanges | undefined;
  goals: NonNullable<OrchestrationV2TurnChanges["goals"]>;
  goal: OrchestrationV2TurnContext["goal"];
}) {
  const { model, context, previousWindow, goals, goal } = input;
  const window = input.maxTokens ?? context.window;
  const reported = model && model !== input.requested;
  const changedGoal = goalChanged(context.goal, goal);
  if (!reported && !goals.length && !changedGoal && window === context.window) return undefined;
  const { window: _estimated, ...start } = input.changes ?? {};
  const changes: OrchestrationV2TurnChanges = {
    ...start,
    ...(previousWindow &&
      window &&
      previousWindow !== window && { window: [previousWindow, window] }),
    ...((goals.length || changedGoal) && {
      goals: [...(start.goals ?? []), ...(goals.length ? goals : [goal?.status ?? null])],
    }),
    ...(reported && { reportedModel: [input.requested, model] }),
  };
  return {
    context: { ...context, window, goal },
    changes: Object.keys(changes).length ? changes : undefined,
  };
}
