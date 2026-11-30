import type {
  DiscoveredLocalServer,
  ProjectBoardItem,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  findReferencedProjectBoardItem,
  formatProjectBoardCardPrompt,
  formatProjectBoardDigest,
} from "@t3tools/shared/projectBoard";
import { workModeInstruction } from "@t3tools/shared/workMode";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as PortScanner from "../preview/PortScanner.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { turnWorkMode } from "../workMode/WorkModeService.ts";

/**
 * Production turns include the worktree, port, and board prefix. The default
 * stays off so recorded provider sessions keep the user's exact text.
 */
export const TurnContextPrompts = Context.Reference<boolean>(
  "t3/orchestration-v2/TurnContextPrompts",
  { defaultValue: () => false },
);

type PortScan = PortScanner.PortDiscovery["Service"]["scan"];

let registeredPortScan: PortScan | null = null;

/** The server registers the shared port scanner. Tests leave this unset. */
export function registerTurnPortScan(scan: PortScan): void {
  registeredPortScan = scan;
}

function turnPortScan(): PortScan {
  return registeredPortScan ?? (() => Effect.succeed([]));
}

let registeredBoardItems:
  | ((projectId: ProjectId) => Effect.Effect<ReadonlyArray<ProjectBoardItem>>)
  | null = null;

/** BoardService registers this so a turn can read cards without depending on that layer. */
export function registerTurnBoardItems(
  read: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<ProjectBoardItem>>,
): void {
  registeredBoardItems = read;
}

type BoardCardStart = (input: {
  readonly projectId: ProjectId;
  readonly item: ProjectBoardItem;
  readonly threadId: ThreadId;
}) => Effect.Effect<void>;

let registeredBoardCardStart: BoardCardStart | null = null;

/** BoardService registers this so a thread that starts from a card moves it in progress. */
export function registerTurnBoardCardStart(start: BoardCardStart): void {
  registeredBoardCardStart = start;
}

/**
 * A delegated child works on the one task its prompt carries, so it gets no
 * board digest. It can still call `board_digest`.
 */
export function turnBoardItems(
  projectId: ProjectId,
  lineage?: { readonly relationshipToParent: "fork" | "subagent" | null },
): Effect.Effect<ReadonlyArray<ProjectBoardItem>> {
  const read = registeredBoardItems;
  if (!read || lineage?.relationshipToParent === "subagent") return Effect.succeed([]);
  return read(projectId).pipe(
    Effect.timeout(Duration.seconds(2)),
    Effect.catchCause(() => Effect.succeed([])),
  );
}

export interface OtherThreadPortOwner {
  readonly port: number;
  readonly processName: string | null;
  readonly threadId: ThreadId;
}

export function selectOtherThreadPortOwners(
  servers: ReadonlyArray<DiscoveredLocalServer>,
  currentThreadId: ThreadId,
): ReadonlyArray<OtherThreadPortOwner> {
  const owners: OtherThreadPortOwner[] = [];
  for (const server of servers) {
    if (!server.terminal || server.terminal.threadId === currentThreadId) continue;
    owners.push({
      port: server.port,
      processName: server.processName,
      threadId: server.terminal.threadId,
    });
  }
  return owners;
}

export function formatWorkspaceScopePromptBlock(input: {
  readonly cwd: string;
  readonly branch: string | null;
}): string {
  const branchLine = input.branch ? `Branch: ${input.branch}` : "Branch: (unknown)";
  return [
    "<t3_workspace_scope>",
    "This thread is attached to a Git worktree. All file edits, commits, git commands, and dev servers must use this directory as the working directory. Do not switch to another clone of the same repository.",
    `Path: ${input.cwd}`,
    branchLine,
    "If you need a different path, stop and ask the user to confirm that exact path first.",
    "</t3_workspace_scope>",
  ].join("\n");
}

function formatActivePortsPromptBlock(
  entries: ReadonlyArray<{
    readonly port: number;
    readonly processName: string | null;
    readonly threadTitle: string;
  }>,
): string | null {
  if (entries.length === 0) return null;
  const lines = entries
    .toSorted((left, right) => left.port - right.port)
    .map(
      (entry) =>
        `- ${entry.port}${entry.processName ? ` (${entry.processName})` : ""}: thread "${entry.threadTitle}"`,
    );
  return [
    "<t3_active_ports>",
    "Other threads in this environment currently have local dev servers running on these ports. Do not stop, reuse, or rebind them without checking with the user first:",
    ...lines,
    "</t3_active_ports>",
  ].join("\n");
}

const lastBoardDigestKeyByThread = new Map<ThreadId, string>();

/**
 * The digest stays in the provider's history, so a thread only gets it again
 * when a card is added, removed, renamed, or changes status. Linked-turn counts
 * move every turn and are left out of the key. A server restart sends it once
 * more; agents can always call `board_digest` for a fresh copy.
 */
function shouldSendBoardDigest(
  threadId: ThreadId,
  activeItems: ReadonlyArray<ProjectBoardItem>,
): boolean {
  const key = activeItems
    .map((item) => `${item.id}\t${item.status}\t${item.area ?? ""}\t${item.title}`)
    .join("\n");
  if (lastBoardDigestKeyByThread.get(threadId) === key) return false;
  lastBoardDigestKeyByThread.set(threadId, key);
  return true;
}

const injectedBoardCardsByThread = new Map<ThreadId, Set<string>>();

/** A card's brief stays in the provider's history, so each thread gets it once. */
function shouldInjectBoardCard(threadId: ThreadId, itemId: string): boolean {
  const injected = injectedBoardCardsByThread.get(threadId) ?? new Set<string>();
  if (injected.has(itemId)) return false;
  injected.add(itemId);
  injectedBoardCardsByThread.set(threadId, injected);
  return true;
}

function prependBlock(input: string, block: string | null): string {
  if (!block) return input;
  const trimmed = input.trim();
  if (!trimmed) return block;
  return `${block}\n\n${trimmed}`;
}

/**
 * A leading slash is a provider command (`/compact`, `/goal`, `/compress`, Pi
 * expansions). Prefixing it makes the adapter treat the command as a prompt.
 */
export function isProviderSlashCommand(text: string): boolean {
  return text.trimStart().startsWith("/");
}

/**
 * Prefixes the text a provider receives. A port scan or board read that fails
 * or times out leaves the rest of the turn unchanged. Slash commands pass
 * through unchanged.
 */
export const applyTurnContext = Effect.fn("orchestrationV2.applyTurnContext")(
  function* (input: {
    readonly text: string;
    /** The user's own words, without work-mode or other prefixes; card ids are read from it. */
    readonly userText?: string;
    readonly projectId?: ProjectId;
    readonly threadId: ThreadId;
    readonly worktreePath: string | null;
    readonly branch: string | null;
    readonly boardItems?: ReadonlyArray<ProjectBoardItem>;
    readonly portDiscovery: Pick<PortScanner.PortDiscovery["Service"], "scan">;
    readonly getThreadTitle: (threadId: ThreadId) => Effect.Effect<string | null>;
  }): Effect.fn.Return<string> {
    if (isProviderSlashCommand(input.text)) return input.text;
    let text = input.worktreePath
      ? prependBlock(
          input.text,
          formatWorkspaceScopePromptBlock({ cwd: input.worktreePath, branch: input.branch }),
        )
      : input.text;
    const activeBoardItems = (input.boardItems ?? []).filter((item) => !item.archivedAt);
    const card =
      input.userText === undefined
        ? undefined
        : findReferencedProjectBoardItem(activeBoardItems, input.userText);
    if (card) {
      // A card thread needs its card, not the whole board.
      if (shouldInjectBoardCard(input.threadId, card.id)) {
        text = prependBlock(text, formatProjectBoardCardPrompt(card));
        const start = registeredBoardCardStart;
        if (start && input.projectId !== undefined) {
          yield* start({ projectId: input.projectId, item: card, threadId: input.threadId }).pipe(
            Effect.timeout(Duration.seconds(2)),
            Effect.ignoreCause({ log: true }),
          );
        }
      }
    } else if (
      activeBoardItems.length > 0 &&
      shouldSendBoardDigest(input.threadId, activeBoardItems)
    ) {
      text = prependBlock(text, formatProjectBoardDigest(input.boardItems ?? []));
    }
    if (!text.trim()) return text;

    const discovered = yield* input.portDiscovery.scan().pipe(
      Effect.timeout(Duration.seconds(2)),
      Effect.catchCause(() => Effect.succeed([])),
    );
    const otherOwners = selectOtherThreadPortOwners(discovered, input.threadId);
    if (otherOwners.length === 0) return text;

    const titles = new Map<ThreadId, string | null>();
    for (const threadId of new Set(otherOwners.map((owner) => owner.threadId))) {
      titles.set(
        threadId,
        yield* input.getThreadTitle(threadId).pipe(Effect.orElseSucceed(() => null)),
      );
    }
    const entries = otherOwners.flatMap((owner) => {
      const threadTitle = titles.get(owner.threadId);
      return threadTitle ? [{ port: owner.port, processName: owner.processName, threadTitle }] : [];
    });
    return prependBlock(text, formatActivePortsPromptBlock(entries));
  },
  (effect, input) => Effect.orElseSucceed(effect, () => input.text),
);

/** Single entry point for ProviderTurnStartService: work mode, slash-command guard, board digest, worktree & ports. */
export const enrichTurnContextPrompt = Effect.fn("orchestrationV2.enrichTurnContextPrompt")(
  function* (input: {
    readonly enabled: boolean;
    readonly text: string;
    readonly hasAttachments: boolean;
    readonly thread: {
      readonly id: ThreadId;
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      readonly branch: string | null;
      readonly lineage?: { readonly relationshipToParent: "fork" | "subagent" | null };
    };
    readonly getThreadTitle: (threadId: ThreadId) => Effect.Effect<string | null>;
  }): Effect.fn.Return<string> {
    const bareProviderCommand = !input.hasAttachments && isProviderSlashCommand(input.text);
    if (!input.enabled || bareProviderCommand) return input.text;
    const storedWorkMode = yield* turnWorkMode(input.thread.id);
    const workModeText = workModeInstruction(storedWorkMode);
    const promptedText =
      workModeText === null
        ? input.text
        : input.text.trim().length === 0
          ? workModeText
          : `${workModeText}\n\n${input.text}`;
    const boardItems = yield* turnBoardItems(input.thread.projectId, input.thread.lineage);
    return yield* applyTurnContext({
      text: promptedText,
      userText: input.text,
      projectId: input.thread.projectId,
      threadId: input.thread.id,
      worktreePath: input.thread.worktreePath,
      branch: input.thread.branch,
      boardItems,
      portDiscovery: { scan: turnPortScan() },
      getThreadTitle: input.getThreadTitle,
    });
  },
);

/**
 * ProviderTurnStartService yields this while its layer builds, so `TurnContextPrompts`
 * is read once, where server.ts turns it on.
 */
export const makeTurnContextEnricher = Effect.gen(function* () {
  const enabled = yield* TurnContextPrompts;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  return (
    text: string,
    providerMessage: { readonly attachments: ReadonlyArray<unknown> },
    thread: Parameters<typeof enrichTurnContextPrompt>[0]["thread"],
  ) =>
    enrichTurnContextPrompt({
      enabled,
      text,
      hasAttachments: providerMessage.attachments.length > 0,
      thread,
      getThreadTitle: (threadId) =>
        projectionStore.getThreadShell(threadId).pipe(
          Effect.map((shell) => shell?.title ?? null),
          Effect.orElseSucceed(() => null),
        ),
    });
});
