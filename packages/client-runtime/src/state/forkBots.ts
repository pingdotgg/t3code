import { scopeThreadRef } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  type ForkBotQuestion,
  type ForkBotAskItem,
  type ForkBotItem,
  isForkBotAskItem,
  isForkBotItemSnoozed,
  type ForkBotDraft,
  type ForkBotQueueEntry,
  type ScopedThreadRef,
  type EnvironmentId,
  type ServerSettings,
  WS_METHODS,
} from "@t3tools/contracts";
import { Atom, type AtomRegistry, AsyncResult } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createForkInboxAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  shells: Atom.Atom<readonly EnvironmentThreadShell[]>,
  settingsValueAtom?: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>,
) {
  const botIdsKeyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const ids = new Set<string>();
      for (const thread of get(shells)) {
        if (thread.environmentId === environmentId && thread.botId) ids.add(thread.botId);
      }
      return [...ids].sort().join(",");
    }),
  );

  const botReportsKeyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(shells)
        .filter((thread) => thread.environmentId === environmentId && thread.botId)
        .map(
          (thread) =>
            // The snoozes too: snoozing or waking an ask leaves `reportedAt` as the bot set it.
            `${thread.id}:${thread.botReport?.reportedAt ?? ""}:${thread.archivedAt === null ? "" : "a"}:${thread.settledOverride ?? ""}:${thread.botReport?.snoozes?.map((snooze) => snooze.until).join("|") ?? ""}`,
        )
        .sort()
        .join(","),
    ),
  );

  const inboxEnvironmentIdsAtom = Atom.make((get) =>
    [...new Set(get(shells).map((thread) => thread.environmentId))].sort().join(","),
  );
  // A draft can close after its run ends. Track the latest shell change even
  // for idle threads, without building a sorted string of the whole workspace.
  const botPickersKeyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      let latest = "";
      let count = 0;
      const active = [];
      for (const thread of get(shells)) {
        if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
        count++;
        if (thread.updatedAt > latest) latest = thread.updatedAt;
        if (thread.hasPendingUserInput || thread.runtime?.activeRunId != null) {
          active.push([
            thread.id,
            thread.updatedAt,
            thread.pendingUserInputAt,
            thread.runtime?.activeRunId,
          ]);
        }
      }
      return JSON.stringify([count, latest, active]);
    }),
  );

  const refreshKeyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const directory = settingsValueAtom
        ? (get(settingsValueAtom(environmentId))?.forkBotsDirectory ?? "")
        : "";
      return `${directory}\n${get(botIdsKeyAtom(environmentId))}`;
    }).pipe(Atom.withLabel(`environment-data:fork-bots:refresh-key:${environmentId}`)),
  );
  const queries = {
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-bots:list",
      tag: WS_METHODS.forkBotsList,
      refreshTrigger: ({ environmentId }) => refreshKeyAtom(environmentId),
    }),
    queue: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-bots:queue",
      tag: WS_METHODS.forkBotQueue,
      refreshTrigger: ({ environmentId }) => botReportsKeyAtom(environmentId),
    }),
    questions: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fork-bots:questions",
      tag: WS_METHODS.forkBotQuestions,
      refreshTrigger: ({ environmentId }) => botPickersKeyAtom(environmentId),
    }),
  };
  const botQuestionsAtom = Atom.family((environmentIds: string) =>
    Atom.make((get) => {
      let pending = false;
      const secretThreads: ScopedThreadRef[] = [];
      const questions: Array<ForkBotQuestion & { readonly environmentId: EnvironmentId }> = [];
      const drafts: Array<ForkBotDraft & { readonly environmentId: EnvironmentId }> = [];
      const items: Array<ForkBotQueueEntry & { readonly environmentId: EnvironmentId }> = [];
      for (const id of environmentIds.split(",").filter(Boolean)) {
        const environmentId = id as EnvironmentId;
        const result = get(queries.questions({ environmentId, input: {} }));
        pending ||= result._tag === "Initial";
        const value = AsyncResult.getOrElse(result, () => null);
        for (const tid of value?.secretThreads ?? [])
          secretThreads.push(scopeThreadRef(environmentId, tid));
        for (const question of value?.questions ?? [])
          questions.push({ ...question, environmentId });
        for (const draft of value?.drafts ?? []) drafts.push({ ...draft, environmentId });
        const queue = get(queries.queue({ environmentId, input: {} }));
        for (const entry of AsyncResult.getOrElse(queue, () => null)?.entries ?? []) {
          items.push({ ...entry, environmentId });
        }
      }
      return { pending, questions, drafts, items, secretThreads };
    }),
  );

  // A submitted report stays on the server until the bot reports again. Hide it
  // in both native views, but never mask a later report reusing the same id.
  const submitted = Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(Atom.keepAlive);
  const inboxAtom = Atom.make((get) => {
    const inbox = get(botQuestionsAtom(get(inboxEnvironmentIdsAtom)));
    const sent = get(submitted);
    if (!sent.size) return inbox;
    const reports = new Map(
      get(shells)
        .filter((t) => t.botId)
        .map((t) => [t.environmentId + "\n" + t.id, t.botReport?.reportedAt ?? ""]),
    );
    return {
      ...inbox,
      items: inbox.items.filter((entry) => {
        const report = sent.get(forkBotItemKey(entry));
        return (
          report === undefined ||
          report !== reports.get(entry.environmentId + "\n" + entry.threadId)
        );
      }),
    };
  });
  function markSubmitted(registry: AtomRegistry.AtomRegistry, entry: InboxEntry, report: string) {
    const live = new Set(
      registry
        .get(botQuestionsAtom(registry.get(inboxEnvironmentIdsAtom)))
        .items.map(forkBotItemKey),
    );
    const next = new Map([...registry.get(submitted)].filter(([id]) => live.has(id)));
    next.set(forkBotItemKey(entry), report);
    registry.set(submitted, next);
  }
  return { ...queries, inboxAtom, inboxEnvironmentIdsAtom, markSubmitted };
}

/** Text sent to a bot when the user drops a question from the questions view without answering. */
export const FORK_BOT_DISMISS_TEXT = "Dismissed (user chose not to answer; drop this item)";

/** The line that answers a logged ask: the bot reads which item it settles from the id. */
export function forkBotItemAnswer(id: string, answer: string | readonly string[]) {
  return `${id}: ${typeof answer === "string" ? answer.trim() : answer.join(", ")}`;
}

/** The line that dismisses a logged ask without answering it. */
export function forkBotItemDismiss(id: string) {
  return forkBotItemAnswer(id, FORK_BOT_DISMISS_TEXT);
}

/** The bot T3 opens to at launch when no thread was asked for. */
const FORK_LAUNCH_BOT_ID = "chief-of-staff";

/** The launch bot's thread, preferring the primary environment's. */
export function forkLaunchBotThread<
  T extends { readonly environmentId: EnvironmentId; readonly botId: string | null },
>(threads: ReadonlyArray<T>, primaryEnvironmentId: EnvironmentId | null): T | null {
  const own = threads.filter((thread) => thread.botId === FORK_LAUNCH_BOT_ID);
  return own.find((thread) => thread.environmentId === primaryEnvironmentId) ?? own[0] ?? null;
}

export type ForkLaunchBotPhase = "pending" | "opening" | "done";

/**
 * Open the chief thread, give up, or keep waiting. An empty catalog still reports shells
 * bootstrapped, because there is no environment left to wait on. That is not a settled list.
 */
export function decideForkLaunchBot(input: {
  readonly phase: ForkLaunchBotPhase;
  readonly bootstrapped: boolean;
  readonly catalogSettled: boolean;
  readonly hasTarget: boolean;
}): ForkLaunchBotPhase {
  if (input.phase !== "pending" || !input.bootstrapped || !input.catalogSettled) return input.phase;
  return input.hasTarget ? "opening" : "done";
}

/** Hold the index draft while this launch might still open the chief thread. */
export function forkLaunchBotHold(input: {
  readonly phase: ForkLaunchBotPhase;
  readonly bootstrapped: boolean;
  readonly catalogSettled: boolean;
  readonly hasTarget: boolean;
}): boolean {
  if (input.phase !== "pending") return input.phase === "opening";
  if (!input.bootstrapped || !input.catalogSettled) return true;
  return input.hasTarget;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a picker names the item by id, so "ADS-3" matches "ADS-3: ship it?" but not "ADS-30". */
export function pickerNamesItem(
  picker: {
    readonly questions: ReadonlyArray<{ readonly header: string; readonly question: string }>;
  },
  id: string,
): boolean {
  const pattern = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(id)}(?![A-Za-z0-9])`);
  return picker.questions.some(
    (question) => pattern.test(question.header) || pattern.test(question.question),
  );
}

/** Includes the question, so a bot that asks again under the same id gets a fresh card. */
export const forkBotItemKey = (entry: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly item: ForkBotItem;
}) =>
  [
    entry.environmentId,
    entry.threadId,
    entry.item.id,
    entry.item.kind === "do" ? entry.item.summary : (entry.item.question ?? ""),
  ].join("\n");

type InboxEntry = ForkBotQueueEntry & { readonly environmentId: EnvironmentId };
type Task = InboxEntry & {
  readonly item: ForkBotAskItem | (ForkBotItem & { readonly kind: "do" });
};
export function forkInboxTasks(
  inbox: {
    readonly questions: readonly (ForkBotQuestion & { readonly environmentId: EnvironmentId })[];
    readonly items: readonly InboxEntry[];
  },
  nowMs: number,
) {
  return inbox.items.filter(
    (entry): entry is Task =>
      (entry.item.kind === "do" || isForkBotAskItem(entry.item)) &&
      !isForkBotItemSnoozed(entry.item, nowMs) &&
      !inbox.questions.some(
        (picker) =>
          picker.threadId === entry.threadId &&
          picker.environmentId === entry.environmentId &&
          pickerNamesItem(picker, entry.item.id),
      ),
  );
}

const FORK_BOT_DRAFT_PLATFORM_LABELS: Readonly<Record<string, string>> = {
  imessage: "iMessage",
  slack: "Slack",
  gmail: "Gmail",
};

export interface ForkBotDraftClarificationSource {
  readonly recipientName: string;
  readonly recipientAddress?: string | undefined;
  readonly platform: string;
  readonly note?: string | undefined;
  readonly subject?: string | undefined;
}

export function forkBotDraftClarificationMessage(
  draft: ForkBotDraftClarificationSource,
  clarification: string,
): string {
  const recipient = draft.recipientName.trim() || draft.recipientAddress?.trim() || "recipient";
  const platform = FORK_BOT_DRAFT_PLATFORM_LABELS[draft.platform.trim()] ?? draft.platform.trim();
  const qualifiers = [platform, draft.note?.trim(), draft.subject?.trim()].filter(
    (entry): entry is string => entry !== undefined && entry.length > 0,
  );
  const qualifierText = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
  // oxlint-disable-next-line t3code/no-untranslated-copy, t3code/no-em-dash-copy -- message sent to the bot thread, not UI copy
  return `Draft to ${recipient}${qualifierText} — do not send yet: ${clarification.trim()}`;
}

/** The composer's question button sends `/q`, a Claude Code skill; in a bot's thread, `/here` starts a session with the bot. */
export function forkQuestionsPrompt(botId: string | null | undefined) {
  return botId ? "/here" : "/q";
}
