import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { otherPeople } from "./teamRelayMessaging.ts";
import type { createTeamRelayEnvironmentAtoms } from "./teamRelay.ts";
import {
  BOT_KILL_SWITCH_SYSTEMS,
  BotError,
  type Bot,
  type BotAuditEntry,
  type BotKillSwitchResult,
  type BotKillSwitchStep,
} from "@t3tools/contracts/bots";
import {
  BotSecretRequestError,
  type BotSecretRequest,
  type BotSecretRequestFailure,
} from "@t3tools/contracts/botLifecycle";
import { type BotId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { RoutineImportError } from "@t3tools/contracts/routineImport";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadListRowStatus } from "./threadStatus.ts";
import { mSource, msg, type M } from "gt-i18n";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import * as Persistence from "../platform/persistence.ts";

const isBotError = Schema.is(BotError);
const isRoutineImportError = Schema.is(RoutineImportError);

/** The server's own text for a refused bot call (English), or the error's message. */
export function botFailure(error: unknown): string | null {
  if (isBotError(error) || isRoutineImportError(error)) return error.message;
  return error instanceof Error ? error.message : null;
}

/** Bots (Labs) per environment: the list, and the commands that change it or wake a bot. */
export function createBotsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:list",
    tag: WS_METHODS.botsList,
  });
  const refreshList = (environmentId: EnvironmentId, registry: AtomRegistry.AtomRegistry) =>
    Effect.sync(() => registry.refresh(list({ environmentId, input: {} })));
  const routines = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:routines",
    tag: WS_METHODS.botsRoutinesOverview,
  });
  const refreshRoutines = (
    {
      environmentId,
      input,
    }: { readonly environmentId: EnvironmentId; readonly input: { readonly botId: BotId } },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => registry.refresh(routines({ environmentId, input: { botId: input.botId } })));
  const routineProposals = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:routine-proposals",
    tag: WS_METHODS.botsRoutineProposals,
  });
  const refreshProposals = (
    {
      environmentId,
      input,
    }: { readonly environmentId: EnvironmentId; readonly input: { readonly botId: BotId } },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      registry.refresh(routineProposals({ environmentId, input: { botId: input.botId } }));
      registry.refresh(routines({ environmentId, input: { botId: input.botId } }));
    });
  const writeGrants = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:write-grants",
    tag: WS_METHODS.botsWriteGrants,
  });
  const skills = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:skills",
    tag: WS_METHODS.botSkillsList,
  });
  const skillVersion = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:skill-version",
    tag: WS_METHODS.botSkillsGet,
  });
  const brainFiles = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:brain-files",
    tag: WS_METHODS.botsBrainFiles,
  });
  const brainFile = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:brain-file",
    tag: WS_METHODS.botsBrainFileRead,
  });
  const refreshBrain = (
    {
      environmentId,
      input,
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly botId: BotId; readonly path: string };
    },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      registry.refresh(brainFiles({ environmentId, input: { botId: input.botId } }));
      registry.refresh(
        brainFile({ environmentId, input: { botId: input.botId, path: input.path } }),
      );
    });
  const refreshSkills = (
    {
      environmentId,
      input,
    }: { readonly environmentId: EnvironmentId; readonly input: { readonly botId: BotId } },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => registry.refresh(skills({ environmentId, input: { botId: input.botId } })));
  // One list per environment: answer and cancel name only the request, so this is what they refresh.
  const secretRequests = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:secret-requests",
    tag: WS_METHODS.botsSecretRequestList,
    // Every mount refetches: Settings has no chat activity to refresh it.
    staleTimeMs: 0,
  });
  const refreshSecretRequests = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(secretRequests({ environmentId, input: {} })));
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  return {
    list,
    /** A bot's routines, spend, health and pauses. */
    routines,
    setRoutineLimits: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:set-routine-limits",
      tag: WS_METHODS.botsSetRoutineLimits,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshRoutines,
    }),
    /** Admins only. */
    setRoutineCap: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:set-routine-cap",
      tag: WS_METHODS.botsSetRoutineCap,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshRoutines,
    }),
    upsert: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:upsert",
      tag: WS_METHODS.botsUpsert,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshList(environmentId, registry),
    }),
    setEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:set-enabled",
      tag: WS_METHODS.botsSetEnabled,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshList(environmentId, registry),
    }),
    /** The owner's one-time answer to a bot's `ownerGatewayOffer`. */
    answerOwnerGatewayOffer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:answer-owner-gateway-offer",
      tag: WS_METHODS.botsAnswerOwnerGatewayOffer,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshList(environmentId, registry),
    }),
    /** The owner's one-time answer to a bot's `configureTruHubOffer`. */
    answerConfigureTruHubOffer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:answer-configure-truhub-offer",
      tag: WS_METHODS.botsAnswerConfigureTruHubOffer,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshList(environmentId, registry),
    }),
    /** Puts back what one of a bot's changes to The Hub replaced. */
    undoConfigChange: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:undo-config-change",
      tag: WS_METHODS.botsUndoConfigChange,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshList(environmentId, registry),
    }),
    /** The owner's one-time answer to a bot's `fullAccessOffer`. */
    answerFullAccessOffer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:answer-full-access-offer",
      tag: WS_METHODS.botsAnswerFullAccessOffer,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshList(environmentId, registry),
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:delete",
      tag: WS_METHODS.botsDelete,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshList(environmentId, registry),
    }),
    /** A team bot's open write windows: operators whose writes run without asking for now. */
    writeGrants,
    /** The owner ends an operator's write window now. */
    endWriteGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:end-write-grant",
      tag: WS_METHODS.botsEndWriteGrant,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(writeGrants({ environmentId, input: { botId: input.botId } })),
        ),
    }),
    /** Routines a bot proposed from a turn its owner didn't start, waiting for the owner. */
    routineProposals,
    approveRoutineProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:approve-routine-proposal",
      tag: WS_METHODS.botsApproveRoutineProposal,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshProposals,
    }),
    discardRoutineProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:discard-routine-proposal",
      tag: WS_METHODS.botsDiscardRoutineProposal,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshProposals,
    }),
    /** A bot's skills with their versions, and its built-in behaviour switches. */
    skills,
    /** One skill version's body and files. */
    skillVersion,
    /** Files in the bot's dedicated brain workspace, flagging those always injected into context. */
    brainFiles,
    /** Contents of a single file inside the bot's dedicated brain workspace. */
    brainFile,
    writeBrainFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:write-brain-file",
      tag: WS_METHODS.botsBrainFileWrite,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshBrain,
    }),
    saveSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:save-skill",
      tag: WS_METHODS.botSkillsSave,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshSkills,
    }),
    acceptSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:accept-skill",
      tag: WS_METHODS.botSkillsAccept,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshSkills,
    }),
    discardSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:discard-skill",
      tag: WS_METHODS.botSkillsDiscard,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshSkills,
    }),
    removeSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:remove-skill",
      tag: WS_METHODS.botSkillsRemove,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshSkills,
    }),
    setBehaviours: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:set-behaviours",
      tag: WS_METHODS.botBehavioursSet,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: refreshSkills,
    }),
    /** The bot's audit log, newest first. Rows hold no message text and no email. */
    auditList: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bots:audit-list",
      tag: WS_METHODS.botsAuditList,
    }),
    /** Stops the bot everywhere; turning it back on is `setEnabled`. */
    killSwitch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:kill-switch",
      tag: WS_METHODS.botsKillSwitch,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(list({ environmentId, input: {} }));
          registry.refresh(routines({ environmentId, input: { botId: input.botId } }));
        }),
    }),
    /** Runs the bot's proactive check now in its own proactive thread, not the owner's chat. */
    runProactiveNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:run-proactive-now",
      tag: WS_METHODS.botsRunProactiveNow,
    }),
    /** Starts or continues a bot conversation as a thread and refreshes latestThreadId on the list. */
    message: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:message",
      tag: WS_METHODS.botsMessage,
      onSettled: ({ environmentId }, registry) => refreshList(environmentId, registry),
    }),
    /** Every pending secret request the viewer may answer; read with `input: {}`. */
    secretRequests,
    /** The value goes only here, never to chat. Refreshes the list either way. */
    answerSecretRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:answer-secret-request",
      tag: WS_METHODS.botsSecretRequestAnswer,
      onSettled: refreshSecretRequests,
    }),
    cancelSecretRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:cancel-secret-request",
      tag: WS_METHODS.botsSecretRequestCancel,
      onSettled: refreshSecretRequests,
    }),
    /** The dry run of a routine import from another platform's export: changes nothing. */
    planRoutineImport: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:plan-routine-import",
      tag: WS_METHODS.botsPlanRoutineImport,
    }),
    /** Creates the planned routines, disabled, for their mapped bots. */
    applyRoutineImport: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:apply-routine-import",
      tag: WS_METHODS.botsApplyRoutineImport,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
    }),
  };
}

/** On or off, as a list row shows it; a bot that is off can't be woken until turned back on. */
export function botRunState(bot: Pick<Bot, "enabled">): "on" | "off" {
  return bot.enabled ? "on" : "off";
}

export type BotKillSwitchRowStatus = "pending" | "confirmed" | "failed" | "not_applicable";

export interface BotKillSwitchRow {
  /** A `BOT_KILL_SWITCH_SYSTEMS` key, a legacy step, or a system this client doesn't know. */
  readonly system: string;
  readonly status: BotKillSwitchRowStatus;
  readonly detail: string | null;
  readonly retryable: boolean;
}

const LEGACY_STEPS = [
  "botDisabled",
  "routinesPaused",
  "slackRevoked",
  "trusphereDisabled",
] as const;

function legacyStatus(step: BotKillSwitchStep): BotKillSwitchRowStatus {
  return step.outcome === "done"
    ? "confirmed"
    : step.outcome === "failed"
      ? "failed"
      : "not_applicable";
}

/**
 * One row per system the kill switch cleaned up, known systems first in their fixed order.
 * Servers from before per-system cleanup send only the four steps, which are shown instead.
 */
export function botKillSwitchRows(result: BotKillSwitchResult): ReadonlyArray<BotKillSwitchRow> {
  const systems = result.systems;
  if (systems === undefined) {
    return LEGACY_STEPS.map((system) => ({
      system,
      status: legacyStatus(result[system]),
      detail: result[system].detail ?? null,
      retryable: result[system].outcome === "failed",
    }));
  }
  const known: ReadonlyArray<string> = BOT_KILL_SWITCH_SYSTEMS;
  const keys = [
    ...BOT_KILL_SWITCH_SYSTEMS.filter((system) => systems[system] !== undefined),
    ...Object.keys(systems)
      .filter((system) => !known.includes(system))
      .sort(),
  ];
  return keys.flatMap((system) => {
    const entry = systems[system];
    if (entry === undefined) return [];
    return [
      {
        system,
        status: entry.status,
        detail: entry.detail ?? null,
        retryable: entry.status === "failed" && entry.retryable !== false,
      },
    ];
  });
}

/** Done when nothing is pending or failed; a failed system keeps the sheet open with a retry. */
export function botKillSwitchSettled(rows: ReadonlyArray<BotKillSwitchRow>): boolean {
  return rows.every((row) => row.status === "confirmed" || row.status === "not_applicable");
}

/**
 * The pending requests a bot's card shows. Given a chat, only that chat's requests and those
 * from servers that don't say which chat asked; without one (settings), all of the bot's.
 */
export function botSecretRequestsFor(
  requests: ReadonlyArray<BotSecretRequest>,
  scope: { readonly botId: BotId; readonly threadId?: ThreadId },
): ReadonlyArray<BotSecretRequest> {
  return requests.filter(
    (request) =>
      request.state === "pending" &&
      request.botRef._tag === "local" &&
      request.botRef.botId === scope.botId &&
      (scope.threadId === undefined ||
        request.threadId === undefined ||
        request.threadId === scope.threadId),
  );
}

const SECRET_REQUEST_REFUSALS = {
  not_found: msg("There is no such secret request."),
  not_yours: msg("This secret request is for someone else."),
  already_fulfilled: msg("This secret request was already answered."),
  cancelled: msg("This secret request was cancelled."),
  expired: msg("This secret request expired. Ask the bot to request it again."),
  revoked: msg("This secret request was revoked: its bot is off or gone."),
} satisfies Record<BotSecretRequestFailure, string>;

const isBotSecretRequestError = Schema.is(BotSecretRequestError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

/**
 * Why answering or cancelling failed. Only known server refusals are worded; anything else
 * (a transport or encoding failure, which may carry the input) gets generic copy, so the typed
 * value never reaches the screen.
 */
export function botSecretRequestFailure(failure: unknown, resolve: M = mSource): string {
  if (isBotSecretRequestError(failure)) return resolve(SECRET_REQUEST_REFUSALS[failure.reason]);
  if (isEnvironmentAuthorizationError(failure)) {
    return errorDisplayMessage(failure, resolve) ?? failure.message;
  }
  return resolve(msg("Could not save the secret. Try again."));
}

// Audit subjects and outcomes can contain secret names, private paths and tool arguments.
// Only display recognized actions and public numeric pull request references.
export function botActivityLabel(
  entry: Pick<BotAuditEntry, "kind" | "subject" | "outcome">,
  resolve: M = mSource,
): string {
  const { kind, subject, outcome } = entry;
  if (outcome.startsWith("refused") || outcome === "denied")
    return resolve(msg`Access was declined`);
  if (outcome === "failed")
    return resolve(kind === "reply" ? msg`Could not send a reply` : msg`An action failed`);
  switch (kind) {
    case "tool": {
      if (outcome !== "completed") return resolve(msg`Tool activity`);
      const pr = /^(?:pull_request_create|open_pr|create_pull_request)[:# ]+#?(\d+)$/.exec(subject);
      if (pr) return resolve(msg`Opened PR #${{ number: pr[1] }}`);
      if (/(?:^|__|:)sync_upstream$/.test(subject)) return resolve(msg`Synced with upstream`);
      if (/(?:^|__|:)pull_request_create$/.test(subject))
        return resolve(msg`Opened a pull request`);
      if (/(?:^|__|:)unwatch_pull_request$/.test(subject))
        return resolve(msg`Stopped watching a pull request`);
      if (/(?:^|__|:)watch_pull_request$/.test(subject))
        return resolve(msg`Started watching a pull request`);
      return resolve(msg`Finished using a tool`);
    }
    case "admin":
      if (subject.startsWith("secret:")) return resolve(msg`Accessed a saved credential`);
      if (subject === "enable") return resolve(msg`Turned on`);
      if (subject === "disable") return resolve(msg`Turned off`);
      if (outcome === "stopped") return resolve(msg`Stopped a conversation`);
      return resolve(msg`Updated bot settings`);
    case "wake":
      return resolve(
        outcome.startsWith("secret-removed")
          ? msg`Removed sensitive information`
          : msg`Started working`,
      );
    case "approval":
      if (outcome === "asked") return resolve(msg`Asked for approval`);
      if (outcome === "timed-out") return resolve(msg`Approval request expired`);
      return resolve(msg`Updated an approval request`);
    case "reply":
      return resolve(outcome === "suppressed" ? msg`Skipped a reply` : msg`Sent a reply`);
    case "kill_switch":
      return resolve(msg`Emergency stop activity`);
    case "config":
      return resolve(msg`Changed configuration`);
    case "gate":
    case "gateway":
      return resolve(msg`Checked access`);
    default:
      return resolve(msg`Other bot activity`);
  }
}

export function botConversationStatus(
  bot: Bot | undefined,
  thread: EnvironmentThreadShell | null,
  m: M = mSource,
) {
  const status = thread ? resolveThreadListRowStatus(thread) : null;
  const waiting =
    status === "approval" || status === "input" || status === "action" || status === "request";
  const label = () => {
    if (!bot) return msg`Unavailable`;
    if (!bot.enabled) return msg`Off`;
    if (status === "approval") return msg`Needs approval`;
    if (waiting) return msg`Waiting for you`;
    if (status === "offline") return msg`Offline`;
    if (status === "connecting" || status === "reconnecting") return msg`Connecting`;
    if (status === "failed") return msg`Last run failed`;
    if (status === "working" || status === "preparing") return msg`Working`;
    if (status === "waiting") return msg`Waiting`;
    return thread?.latestRun?.status === "completed" ? msg`Finished a task` : msg`Ready`;
  };
  return {
    label: m(label()),
    waiting: Boolean(bot?.enabled && waiting),
    at:
      bot?.enabled &&
      !waiting &&
      (status === "failed" || (status === "ready" && thread?.latestRun?.status === "completed"))
        ? thread?.latestRun?.completedAt
        : null,
  };
}

export function botGroups<T extends Pick<Bot, "id" | "name">>(
  lists: readonly { environmentId: EnvironmentId; bots: readonly T[] }[],
  overview: Pick<TeamRelayChatOverview, "me" | "people"> | null,
  query: string,
) {
  const needle = query.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(needle);
  const own = lists.flatMap(({ environmentId, bots }) => {
    const rows = bots.filter((bot) => matches(bot.name));
    return rows.length ? [{ environmentId, rows }] : [];
  });
  // The host's bot id and the relay's public key are unrelated. Only names appear in both lists.
  const names = new Set(
    lists.flatMap((list) => list.bots.map((bot) => bot.name.trim().toLowerCase())),
  );
  const seen = new Set<string>();
  const team = (overview ? otherPeople(overview) : [])
    .filter((person) => {
      if (
        !person.bot ||
        person.botCanJoinChannels === false ||
        names.has(person.displayName.trim().toLowerCase()) ||
        seen.has(person.pubkey) ||
        !matches(person.displayName)
      )
        return false;
      seen.add(person.pubkey);
      return true;
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  return { own, team, empty: !own.length && !team.length };
}

export function createBotDirectory(
  connected: Atom.Atom<readonly EnvironmentId[]>,
  messaging: Atom.Atom<EnvironmentId | null>,
  bots: ReturnType<typeof createBotsEnvironmentAtoms>,
  relay: ReturnType<typeof createTeamRelayEnvironmentAtoms>,
) {
  return Atom.make((get) => {
    const lists = get(connected).map((environmentId) => {
      const result = get(bots.list({ environmentId, input: {} }));
      return { environmentId, result, bots: AsyncResult.getOrElse(result, () => null)?.bots ?? [] };
    });
    const environmentId = get(messaging);
    const request = environmentId ? { environmentId, input: {} } : null;
    const overview = request ? get(relay.chatOverview(request)) : null;
    const data = overview ? AsyncResult.getOrElse(overview, () => null) : null;
    const pending =
      lists.some((list) => list.result._tag === "Initial") || overview?._tag === "Initial";
    return {
      lists,
      environmentId,
      pending,
      groups: (query: string) => botGroups(lists, pending ? null : data, query),
    };
  });
}
