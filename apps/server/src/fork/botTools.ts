import { OrchestratorMcpFailure, type ThreadToolOverrides } from "@t3tools/contracts";
import { applyThreadToolOverrides as applyOverrides } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  enforcesTools,
  toolsRefusal,
  WALL_HOLDER_NAMES,
  wallRefusalReason,
} from "../../../../fork/workflows/lib/bot.mjs";
import { ClaudeManagedMcpConfig } from "./claudeMcpWall.ts";
import { loadCaller } from "../mcp/threadAccess.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ServerSettings from "../serverSettings.ts";

// A tool wall lives in a thread's own switches, under names no server can have (they start with a letter), so
// upstream's resolution skips them and they travel with the switches to every thread that copies them.
/** Marks a thread whose MCP servers were limited at launch: only those `ALLOWED` names may be on, anywhere. */
export const LIMITED_AT_LAUNCH = "*limited-at-launch";
const ALLOWED = "*allowed:";

const isWalled = (overrides: ThreadToolOverrides | undefined) =>
  overrides?.mcpServers?.[LIMITED_AT_LAUNCH] === false;
/** Whether a thread's switches carry a wall: for the checks outside this file that refuse it something. */
export const isLimitedAtLaunch = isWalled;
/** A move to a linked machine imports a thread without its switches, so a walled one isn't moved. */
export const LIMITED_MOVE =
  "This thread's MCP servers were limited when it started, and a move to another machine wouldn't carry that limit.";
/** The same, as a move departs: its wall may have come after the move was asked for. */
export const LIMITED_DEPARTURE =
  "This thread's MCP servers are limited, and a move to another machine wouldn't carry that limit.";

const allowedOf = (overrides: ThreadToolOverrides | undefined) =>
  new Set(
    Object.entries(overrides?.mcpServers ?? {})
      .filter(([key, on]) => key.startsWith(ALLOWED) && on)
      .map(([key]) => key.slice(ALLOWED.length)),
  );

/**
 * A thread launched naming the MCP servers it gets: those names are its wall, and no other server is on for it, in any
 * project it runs in and whatever is added later. One it names follows settings, so a server off there stays off. The
 * project's other servers are also switched off by name, as threads launched before the wall read them.
 */
export function onlyMcpServers(
  settings: { readonly mcpServers: Readonly<Record<string, unknown>> },
  names: ReadonlyArray<string>,
): ThreadToolOverrides {
  return {
    mcpServers: {
      ...Object.fromEntries(
        Object.keys(settings.mcpServers)
          .filter((name) => !names.includes(name))
          .map((name) => [name, false]),
      ),
      [LIMITED_AT_LAUNCH]: false,
      ...Object.fromEntries(names.map((name) => [`${ALLOWED}${name}`, true])),
    },
  };
}

/** A thread's switches, as walls only ever narrow them: under both, a server is allowed only if both allow it. */
export function narrowed(
  caller: ThreadToolOverrides | undefined,
  walls: ThreadToolOverrides,
): ThreadToolOverrides {
  const both = { ...caller?.mcpServers, ...walls.mcpServers };
  if (isWalled(caller) && isWalled(walls)) {
    const inCaller = allowedOf(caller);
    for (const name of allowedOf(walls)) if (!inCaller.has(name)) delete both[`${ALLOWED}${name}`];
  }
  return { ...caller, ...walls, mcpServers: both };
}

/**
 * Upstream's `applyThreadToolOverrides`, which every session start, the gateway and a client's list resolve a thread's
 * tools through (`mcp/resolveAgentTools.ts`), then the wall: a walled thread's servers not on its list are off.
 */
export function applyThreadToolOverrides<Tools extends Parameters<typeof applyOverrides>[0]>(
  effective: Tools,
  overrides: ThreadToolOverrides | undefined,
): Tools {
  const applied = applyOverrides(effective, overrides);
  if (!isWalled(overrides)) return applied;
  const allowed = allowedOf(overrides);
  return {
    ...applied,
    mcpServers: Object.fromEntries(
      Object.entries(applied.mcpServers).map(([name, server]) => [
        name,
        allowed.has(name) ? server : { ...server, enabled: false },
      ]),
    ),
  };
}

/**
 * A thread whose servers were limited at launch changes no environment settings: adding a server under a new name
 * would give it one its launch never named. A thread with a server switched off by hand is not limited so.
 */
export const refuseLimitedThread = (
  thread: { readonly toolOverrides?: ThreadToolOverrides | undefined } | undefined,
) =>
  isWalled(thread?.toolOverrides)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This thread's MCP servers were limited when it started, so it can't change this environment's settings.",
        }),
      )
    : Effect.void;

const startsUnwalled = (what: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `This thread's MCP servers were limited when it started, so it can't ${what}: that would run without its limit.`,
  });

/**
 * `schedule_task` from a walled thread: only a task bound to the thread itself, which keeps its wall. A saved task
 * carries no switches, so one that starts a new thread would start it unwalled. Changing or deleting a saved task (the
 * owner's, as likely as its own) is refused.
 */
export const refuseLimitedSchedule = Effect.fn("botTools.refuseLimitedSchedule")(function* (
  input:
    | {
        readonly bindToCurrentThread?: boolean | undefined;
        readonly projectId?: string | undefined;
      }
    | "update"
    | "delete",
) {
  const { caller } = yield* loadCaller();
  if (caller === undefined || !isWalled(caller.toolOverrides)) return;
  if (
    input === "update" ||
    input === "delete" ||
    input.bindToCurrentThread === false ||
    (input.projectId !== undefined && input.projectId !== caller.projectId)
  )
    return yield* startsUnwalled(
      "schedule a task that starts a new thread, or change or delete a saved one",
    );
});

/** Work a walled thread sends to a linked machine starts there with no wall, so it isn't sent. */
export const refuseLimitedRemote = Effect.fn("botTools.refuseLimitedRemote")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  environmentId: string | undefined,
) {
  if (
    environmentId === undefined ||
    PeerForwarding.remoteTarget(scope, environmentId as never) === undefined
  )
    return;
  const { caller } = yield* loadCaller();
  if (caller !== undefined && isWalled(caller.toolOverrides))
    return yield* startsUnwalled("start work on a linked machine");
});

/** A thread-starting call a walled thread would forward to a linked machine, refused before it leaves. */
export const refuseLimitedForward = (
  thread: { readonly toolOverrides?: ThreadToolOverrides | undefined } | undefined,
  what = "start work on a linked machine",
) => (isWalled(thread?.toolOverrides) ? Effect.fail(startsUnwalled(what)) : Effect.void);

/**
 * Whether a caller's wall covers a thread it writes to: always without a wall; with one, only a thread walled at least as
 * tightly (its allowed servers all the caller's), since what it's told it runs with its own servers.
 */
const wallCovers = (
  caller: ThreadToolOverrides | undefined,
  target: ThreadToolOverrides | undefined,
) => {
  if (!isWalled(caller)) return true;
  if (!isWalled(target)) return false;
  const allowed = allowedOf(caller);
  return [...allowedOf(target)].every((name) => allowed.has(name));
};

/**
 * A walled thread's write to another thread (a message, a queue edit, its agent, …) where its wall doesn't cover it. A
 * target it can't see (`null`: gone or deleted) has no wall it can check, so it isn't written to either.
 */
export const refuseLessWalledTarget = (
  caller: { readonly toolOverrides?: ThreadToolOverrides | undefined } | undefined,
  target: { readonly toolOverrides?: ThreadToolOverrides | undefined } | null,
) =>
  wallCovers(caller?.toolOverrides, target?.toolOverrides)
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            target === null
              ? "This thread's MCP servers are limited, and that thread can't be found, so its limit can't be checked: this thread can't write to it."
              : "This thread's MCP servers are limited, and that thread's aren't limited as tightly, so this thread can't write to it: what it's told would run with servers this one can't have.",
        }),
      );

/**
 * A walled thread's new switches, as `thread.tool-overrides.set` stores them: a client, such as a tools panel that knows
 * nothing of the wall, may narrow it (allowed names it leaves out, or switches off) but never drop or widen it.
 */
export function keptWall(
  current: ThreadToolOverrides | undefined,
  next: ThreadToolOverrides,
): ThreadToolOverrides {
  if (!isWalled(current)) return next;
  const allowed = allowedOf(current);
  const asked = allowedOf(next);
  const narrowed = isWalled(next) ? [...allowed].filter((name) => asked.has(name)) : [...allowed];
  return {
    ...next,
    mcpServers: {
      ...Object.fromEntries(
        Object.entries(next.mcpServers ?? {}).filter(([key]) => !key.startsWith("*")),
      ),
      [LIMITED_AT_LAUNCH]: false,
      ...Object.fromEntries(narrowed.map((name) => [`${ALLOWED}${name}`, true])),
    },
  };
}

/** Whether the agent holds the wall (`enforcesTools`); its driver, and why not, when it doesn't. */
function holding(
  instanceId: string,
  providers: ReadonlyArray<{ readonly driver: string; readonly instanceId: string }>,
  providerInstances: Readonly<Record<string, { readonly config?: unknown } | undefined>>,
  managedMcpConfig: boolean,
): "holds" | "unknown" | { readonly driver: string; readonly reason: string } {
  const provider = providers.find((candidate) => String(candidate.instanceId) === instanceId);
  if (provider === undefined) return "unknown";
  const config = providerInstances[instanceId]?.config as
    | { readonly source?: unknown; readonly agentId?: unknown }
    | undefined;
  const acpAgentId =
    provider.driver === "acpRegistry" &&
    config?.source !== "local" &&
    typeof config?.agentId === "string"
      ? config.agentId.trim() || null
      : null;
  const resolved = { driver: provider.driver, acpAgentId, managedMcpConfig };
  return enforcesTools(resolved)
    ? "holds"
    : { driver: String(provider.driver), reason: wallRefusalReason(resolved) };
}

/**
 * Why a launch naming its MCP servers can't run on this agent, or null when it can: the agent must hold the wall
 * (`enforcesTools`), or the narrowed list would be a wall with a hole in it.
 */
export function mcpServersRefusal(
  instanceId: string,
  providers: ReadonlyArray<{ readonly driver: string; readonly instanceId: string }>,
  providerInstances: Readonly<Record<string, { readonly config?: unknown } | undefined>>,
  managedMcpConfig: boolean,
): string | null {
  const found = holding(instanceId, providers, providerInstances, managedMcpConfig);
  if (found === "holds") return null;
  if (found === "unknown") return `agent "${instanceId}" is not configured on this server`;
  return toolsRefusal(
    instanceId,
    found.driver,
    `drop \`mcpServers\` or run the step on ${WALL_HOLDER_NAMES}`,
    found.reason,
  );
}

/** How `limitedAgentRefusal` opens, before the agents it names, so a check can know it whichever agents those are. */
export const LIMITED_AGENT_PREFIX = "This thread's MCP servers are limited, and only ";

/**
 * Whether a dispatch failed on `limitedSwitchRefusal`. Settings it reads can change (an agent configured, settings read
 * again), so the orchestrator keeps no rejected receipt for it: the same command sent again is judged again.
 */
export const isLimitedAgentRefusal = (error: unknown) =>
  (error as { readonly _tag?: unknown })._tag === "OrchestratorDispatchError" &&
  String((error as { readonly cause?: unknown }).cause).startsWith(LIMITED_AGENT_PREFIX);

/**
 * A message the server sends for a walled thread on its own (a delegated result sent again after the steer missed its
 * turn), with the agent it names refused by `limitedSwitchRefusal`: sent on the thread's own agent instead, as any
 * message without one runs, and logged. Retried as it was, it would be refused until it was dropped.
 */
export const onOwnAgentIfLimited = <
  C extends { readonly commandId: string; readonly modelSelection?: unknown },
  A,
  E,
  R,
>(threads: {
  readonly dispatch: (command: C) => Effect.Effect<A, E, R>;
}) => ({
  dispatch: (command: C) =>
    threads.dispatch(command).pipe(
      Effect.catchIf(
        (error) => command.modelSelection !== undefined && isLimitedAgentRefusal(error),
        () => {
          const { modelSelection: _refused, ...rest } = command;
          return Effect.logWarning("fork.walls.message-on-own-agent", {
            commandId: command.commandId,
          }).pipe(
            Effect.andThen(
              threads.dispatch({ ...rest, commandId: `${command.commandId}:own-agent` } as C),
            ),
          );
        },
      ),
    ),
});

/**
 * Why a walled thread's work can't run on this agent, or null when it can: only on one that holds the wall (`holding`,
 * which an agent it doesn't know fails too) does the wall have no hole in it. Settings that can't be read refuse. Said
 * to whoever asked (an agent's tool call, a client's command), not as a workflow step's remedy.
 */
const limitedAgentRefusal = Effect.fn("botTools.limitedAgentRefusal")(function* <E, R>(
  overrides: ThreadToolOverrides | undefined,
  instanceId: string,
  providers: ReadonlyArray<{ readonly driver: string; readonly instanceId: string }>,
  settings: Effect.Effect<{ readonly providerInstances: unknown }, E, R>,
) {
  if (!isWalled(overrides)) return null;
  const providerInstances = yield* settings.pipe(
    Effect.map(
      (current) => current.providerInstances as Record<string, { readonly config?: unknown }>,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const managedMcpConfig = (yield* ClaudeManagedMcpConfig)();
  const found =
    providerInstances === undefined
      ? "unread"
      : holding(instanceId, providers, providerInstances, managedMcpConfig);
  if (found === "holds") return null;
  const why =
    found === "unread"
      ? "this server's settings can't be read, so no agent can be shown to hold it"
      : found === "unknown"
        ? `agent "${instanceId}" isn't configured on this server`
        : `agent "${instanceId}" (driver "${found.driver}"): ${found.reason}`;
  return `${LIMITED_AGENT_PREFIX}${WALL_HOLDER_NAMES} can hold that limit: ${why}. Run this thread's work on ${WALL_HOLDER_NAMES}.`;
});

/** A walled thread's work, refused on an agent that can't hold its wall (`limitedAgentRefusal`). */
export const refuseLimitedAgent = Effect.fn("botTools.refuseLimitedAgent")(function* <E, R>(
  overrides: ThreadToolOverrides | undefined,
  instanceId: string,
  providers: ReadonlyArray<{ readonly driver: string; readonly instanceId: string }>,
  settings: Effect.Effect<{ readonly providerInstances: unknown }, E, R>,
) {
  const message = yield* limitedAgentRefusal(overrides, instanceId, providers, settings);
  if (message !== null)
    return yield* new OrchestratorMcpFailure({ code: "capability_denied", message });
});

/**
 * The orchestrator's own check, under every client and tool: why a command that puts a walled thread's work on this
 * agent (`provider.switch`, `thread.model-selection.set`, a message naming its model) is refused, or null. It runs as
 * the command is made, never on replay, so events already stored rebuild as they are.
 */
export const limitedSwitchRefusal = Effect.fn("botTools.limitedSwitchRefusal")(function* <
  E1,
  R1,
  E2,
  R2,
>(
  overrides: ThreadToolOverrides | undefined,
  instanceId: string,
  driver: Effect.Effect<string, E1, R1>,
  settings: Effect.Effect<{ readonly providerInstances: unknown }, E2, R2>,
) {
  if (!isWalled(overrides)) return null;
  const found = yield* Effect.option(driver);
  return yield* limitedAgentRefusal(
    overrides,
    instanceId,
    Option.isSome(found) ? [{ driver: found.value, instanceId }] : [],
    settings,
  );
});

/**
 * This server's settings, from a tool handler whose tool doesn't declare them: a registration hands each call every
 * service the server was built with. Not there, it fails, so `refuseLimitedAgent` refuses.
 */
export const settingsHere = Effect.flatMap(
  Effect.serviceOption(ServerSettings.ServerSettingsService),
  (service) =>
    Option.isNone(service)
      ? Effect.fail("no settings" as const)
      : service.value.getSettings.pipe(Effect.mapError(() => "no settings" as const)),
);
