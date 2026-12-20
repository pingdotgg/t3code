import {
  isCompactionCommandMessage,
  type BotEmotionLabel,
  type EnvironmentId,
  type OrchestrationV2TurnItem,
  type RunId,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { botMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { Atom } from "effect/reactivity";

import { resolveComposerDispatchMode, type ComposerDispatchMode } from "./composerDispatch.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "./models.ts";
import { resolveActiveThreadRun, threadCanSteer } from "./threadWorkflows.ts";

// The bot's conversation never ends, so only the tail is read; the active turn is always there.
export const BOT_ACTIVITY_TURN_ITEM_TAIL = 40;

export type BotTurnItemRow = {
  readonly item:
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
        "id" | "type" | "inputIntent"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>,
        "id" | "type" | "text"
      >
    | Pick<Extract<OrchestrationV2TurnItem, { readonly type: "reasoning" }>, "id" | "type" | "text">
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "proposed_plan" }>,
        "id" | "type" | "markdown"
      >
    | Pick<Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>, "id" | "type">
    | Pick<
        Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
        "id" | "type" | "status" | "toolName" | "output"
      >
    | {
        readonly id: string;
        readonly type: Exclude<
          OrchestrationV2TurnItem["type"],
          | "user_message"
          | "assistant_message"
          | "reasoning"
          | "proposed_plan"
          | "notification"
          | "dynamic_tool"
        >;
      };
};

export interface BotTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/** The chosen environment's bot, else the primary environment's, else the first known one's. */
export function resolveBotTarget(input: {
  readonly chosenEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly botOf: (environmentId: EnvironmentId) => ServerConfig["bot"];
}): BotTarget | null {
  const candidates = [
    input.chosenEnvironmentId,
    input.primaryEnvironmentId,
    ...input.environmentIds,
  ];
  for (const environmentId of candidates) {
    if (environmentId === null || !input.environmentIds.includes(environmentId)) continue;
    const bot = input.botOf(environmentId);
    if (bot !== undefined) return { environmentId, threadId: bot.threadId };
  }
  return null;
}

/** Which machine's bot this device shows, following the `botEnvironmentId` client setting. */
export function createBotTargetAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "bot"> | null>;
  readonly botEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
}) {
  let previous: BotTarget | null = null;
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    let primaryEnvironmentId: EnvironmentId | null = null;
    for (const [environmentId, entry] of catalog.entries) {
      if (entry.target._tag === "PrimaryConnectionTarget") primaryEnvironmentId = environmentId;
    }
    const next = resolveBotTarget({
      chosenEnvironmentId: get(input.botEnvironmentIdAtom),
      primaryEnvironmentId,
      environmentIds: [...enabledEnvironmentIds(catalog)],
      botOf: (environmentId) => get(input.serverConfigValueAtom(environmentId))?.bot,
    });
    if (next?.environmentId !== previous?.environmentId || next?.threadId !== previous?.threadId) {
      previous = next;
    }
    return previous;
  }).pipe(Atom.withLabel("environment-bot-target"));
}

function isBotResponseBoundary(item: BotTurnItemRow["item"]): boolean {
  if (item.type === "notification") return true;
  if (item.type !== "user_message") return false;
  return item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer";
}

function cleanBotMarkdownLine(line: string): string {
  let text = line.trim();
  if (text.length === 0) return "";
  text = text.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "");
  text = text.replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/[`*_~]+/g, "");
  return text.replace(/\s+/g, " ").trim();
}

function isDecorativeBotMarkdownLine(line: string): boolean {
  return /^[-*_]{3,}$/.test(line) || /^\|?[\s:-]+\|[\s|:-]*$/.test(line);
}

function isBotHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  return /^#{1,6}\s+\S/.test(trimmed) || /^\*\*[^*]+\*\*$/.test(trimmed);
}

/**
 * Extracts one readable prose line from agent-authored Markdown while skipping fenced code blocks,
 * so compact bot capsules show what the agent is saying rather than raw commands or syntax noise.
 */
export function formatBotAgentTextSnippet(
  rawText: string,
  kind: "assistant" | "reasoning",
): string | null {
  const lines = rawText.split(/\r?\n/);
  let inCodeFence = false;
  const proseLines: string[] = [];
  let latestHeading: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || trimmed.length === 0 || isDecorativeBotMarkdownLine(trimmed)) continue;

    const cleaned = cleanBotMarkdownLine(trimmed);
    if (cleaned.length === 0) continue;

    if (kind === "reasoning" && isBotHeadingLine(trimmed)) {
      latestHeading = cleaned;
    }
    proseLines.push(cleaned);
  }

  if (kind === "reasoning" && latestHeading !== null) return latestHeading;
  if (proseLines.length === 0) return null;

  const last = proseLines.at(-1)!;
  // Avoid flashing a 1–3 char token right after a newline while an earlier prose line exists.
  if (last.length < 4 && proseLines.length > 1) {
    return proseLines.at(-2)!;
  }
  return last;
}

/** Finds the latest assistant message in the active turn so live text deltas can be subscribed to. */
export function findLatestActiveBotAssistantItemId(
  turnItems: ReadonlyArray<BotTurnItemRow>,
): string | undefined {
  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index]!.item;
    if (isBotResponseBoundary(item)) return undefined;
    if (item.type === "assistant_message") return item.id;
  }
  return undefined;
}

/**
 * Resolves the latest agent-authored text in the current turn (assistant message, reasoning, or
 * proposed plan), ignoring CLI commands and other tool calls.
 */
export function resolveBotAgentText(
  turnItems: ReadonlyArray<BotTurnItemRow>,
  liveAssistantItemId: string | undefined,
  liveAssistantText: string | null,
): {
  readonly text: string | null;
  readonly hasReasoning: boolean;
  readonly emotion: BotEmotionLabel | null;
} {
  let hasReasoning = false;
  let resolved: string | null = null;
  let emotion: BotEmotionLabel | null = null;

  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index]!.item;
    if (isBotResponseBoundary(item)) break;

    if (item.type === "reasoning") {
      hasReasoning = true;
      if (resolved === null) {
        resolved = formatBotAgentTextSnippet(item.text, "reasoning");
      }
      continue;
    }

    if (item.type === "dynamic_tool") {
      const sent = item.status === "completed" ? botMessageFromToolItem(item) : undefined;
      if (sent !== undefined) {
        if (emotion === null && sent.emotion !== undefined) {
          emotion = sent.emotion.label;
        }
        if (resolved === null) {
          resolved = formatBotAgentTextSnippet(sent.text, "assistant");
        }
      }
      continue;
    }

    if (resolved !== null) continue;

    if (item.type === "assistant_message") {
      const source =
        item.id === liveAssistantItemId && liveAssistantText !== null
          ? liveAssistantText
          : item.text;
      resolved = formatBotAgentTextSnippet(source, "assistant");
      continue;
    }
    if (item.type === "proposed_plan") {
      resolved = formatBotAgentTextSnippet(item.markdown, "assistant");
    }
  }

  return { text: resolved, hasReasoning, emotion };
}

const ACTIVE_BOT_RUN_STATUSES = new Set<ThreadStructure["runs"][number]["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function isSettledCompactionStatus(
  status: ThreadStructure["turnItems"][number]["status"],
): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

export interface BotComposerPendingMessage {
  readonly id: string;
  readonly text?: string | undefined;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}

export interface BotComposerSendState {
  readonly running: boolean;
  readonly activeRunId: RunId | null;
  readonly canSteer: boolean;
  readonly dispatchMode: ComposerDispatchMode;
}

/**
 * Resolves how a bot composer send should be dispatched so active runs steer even before full
 * thread detail hydrates, when list status is masked by a pending request or wait state, or
 * during rapid back-to-back sends before projection catch-up.
 */
export function resolveBotComposerSendState(input: {
  readonly shell: Pick<EnvironmentThreadShell, "runtime"> | null;
  readonly projection: ThreadStructure | null;
  readonly pendingMessages?: ReadonlyArray<BotComposerPendingMessage> | undefined;
}): BotComposerSendState {
  const activeRun = input.projection === null ? null : resolveActiveThreadRun(input.projection);
  const shellRuntimeStale =
    input.projection !== null &&
    ((input.shell?.runtime?.activeRunId != null &&
      input.projection.runs.some(
        (run) =>
          run.id === input.shell?.runtime?.activeRunId && !ACTIVE_BOT_RUN_STATUSES.has(run.status),
      )) ||
      (input.shell?.runtime?.status === "queued" &&
        activeRun === null &&
        !input.projection.runs.some((run) => run.status === "queued" && run.queueHeld !== true)));
  const shellRuntimeActive = threadRuntimeIsActive(input.shell?.runtime) && !shellRuntimeStale;
  const unprojectedSends = (input.pendingMessages ?? []).filter(
    (pending) =>
      !(
        input.projection?.messages.some((message) => message.id === pending.id) ||
        input.projection?.runs.some((run) => run.userMessageId === pending.id)
      ),
  );
  const running = activeRun !== null || shellRuntimeActive || unprojectedSends.length > 0;
  const activeRunId =
    activeRun?.id ?? (shellRuntimeActive ? (input.shell?.runtime?.activeRunId ?? null) : null);
  const activeRunMessage =
    activeRun === null
      ? undefined
      : input.projection?.messages.find((message) => message.id === activeRun.userMessageId);
  const activeCompactSettled =
    input.projection !== null &&
    activeRunId !== null &&
    input.projection.turnItems.some(
      (item) =>
        item.runId === activeRunId &&
        item.type === "compaction" &&
        isSettledCompactionStatus(item.status),
    );
  const pendingCompactCommand = unprojectedSends.some((pending) =>
    isCompactionCommandMessage({
      role: "user",
      text: pending.text ?? "",
      ...(pending.attachments === undefined ? {} : { attachments: pending.attachments }),
    }),
  );
  const compactCommandIsActive =
    pendingCompactCommand ||
    (activeRunMessage !== undefined &&
      isCompactionCommandMessage(activeRunMessage) &&
      !activeCompactSettled);
  const compactionRunning =
    input.projection !== null &&
    activeRunId !== null &&
    input.projection.turnItems.some(
      (item) =>
        item.runId === activeRunId && item.type === "compaction" && item.status === "running",
    );
  const canSteer = threadCanSteer(input.projection, {
    compactCommandIsActive,
    compactionRunning,
    activeRunId,
  });
  const dispatchMode = resolveComposerDispatchMode({
    running,
    alternateModifier: false,
    canSteer,
    alwaysSteer: true,
  });
  return { running, activeRunId, canSteer, dispatchMode };
}
