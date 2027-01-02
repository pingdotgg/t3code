import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  awaitsCaptainReply,
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
  type ThreadCaptain,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { CAPTAIN_ROLE_ITEM_PREFIX, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, part, plural, type M } from "gt-i18n";

import { deadlineStore } from "../clock.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import type { LinkRequestItem } from "../linkRequest.ts";
import type { SecretRequestItem } from "../secretRequest.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
  type EnvironmentThreadStructure,
  resolveThreadWorkingStartedAt,
} from "./models.ts";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "./threadRequests.ts";
import { type CaptainMove, type CaptainMoveClient, sendCaptainMoves } from "./captainMoves.ts";
import {
  findSameRepositoryFolderProject,
  resolveProjectDisplayTitle,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";
import { isAtomCommandInterrupted, squashAtomCommandFailure } from "./runtime.ts";
import { resolveSubagentMetadata } from "./subagentDisplay.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";
import { isAnsweringChildQuestion } from "./threadShell.ts";
import type { ThreadListStatus } from "./threadStatus.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";
import * as ThreadUndo from "./threadUndo.ts";

/**
 * What a thread's menus offer: true to end the role, false to take it, undefined for neither. A
 * captain can always go back, also after Labs turns the feature off.
 */
export const captainMenuState = (
  thread: Pick<EnvironmentThreadShell, "captain" | "lineage" | "delegatedFrom">,
  captainsEnabled: boolean,
): boolean | undefined =>
  thread.captain
    ? true
    : captainsEnabled && isListedThreadLineage(thread.lineage) && thread.delegatedFrom == null
      ? false
      : undefined;

export type ListedCaptain = Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">;

type MovableThread = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "captain"
  | "lineage"
  | "delegatedFrom"
  | "workflowRun"
  | "handoff"
  | "archivedAt"
>;

/**
 * Whether a captain on `captainEnvironmentId` can run threads of `environmentId`: always on its
 * own machine, and elsewhere when both servers can hand a thread over (`claims`).
 */
const reaches = (
  captainEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
  claims: ReadonlySet<EnvironmentId>,
) =>
  captainEnvironmentId === environmentId ||
  (claims.has(captainEnvironmentId) && claims.has(environmentId));

/** Whether a captain can take this thread over. The server checks the same rules. */
const canMoveToCaptain = (thread: MovableThread) =>
  thread.captain == null &&
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null &&
  thread.handoff == null &&
  thread.archivedAt === null;

/**
 * The captains that can take over all of these threads. Captains among the threads stay where
 * they are: the open thread joins a selection, and it can be one.
 */
export function captainsFor(
  threads: ReadonlyArray<MovableThread>,
  captains: ReadonlyArray<ListedCaptain>,
  claims: ReadonlySet<EnvironmentId>,
): ReadonlyArray<ListedCaptain> {
  const moving = threads.filter((thread) => thread.captain == null);
  return moving.length > 0 && moving.every(canMoveToCaptain)
    ? captains.filter((captain) =>
        moving.every((thread) => reaches(captain.environmentId, thread.environmentId, claims)),
      )
    : [];
}

/**
 * The threads of a group that this captain can take over. Unlike a selection it gives what fits and
 * leaves the rest where it is, such as threads on a machine with an older version.
 */
export const groupThreadsFor = <Thread extends MovableThread>(
  members: ReadonlyArray<Thread>,
  captain: Pick<ListedCaptain, "environmentId" | "id">,
  claims: ReadonlySet<EnvironmentId>,
): Thread[] =>
  members.filter(
    (thread) =>
      reaches(captain.environmentId, thread.environmentId, claims) &&
      !(thread.id === captain.id && thread.environmentId === captain.environmentId) &&
      canMoveToCaptain(thread),
  );

type GroupedThread = MovableThread &
  ThreadSnoozeShell &
  Pick<EnvironmentThreadShell, "group" | "settledOverride">;

/**
 * The other threads listed under the same group heading as `thread` that it can take over as a
 * captain. Settled threads are history, and a settled captain is offered no threads.
 */
export function groupThreadsForNewCaptain<Thread extends GroupedThread>(
  thread: GroupedThread,
  threads: ReadonlyArray<Thread>,
  now: string,
  claims: ReadonlySet<EnvironmentId>,
): Thread[] {
  const groupId = thread.group?.id;
  if (groupId === undefined || thread.settledOverride === "settled") return [];
  const snoozed = effectiveSnoozed(thread, { now });
  return groupThreadsFor(threads, thread, claims).filter(
    (member) =>
      member.group?.id === groupId &&
      member.settledOverride !== "settled" &&
      effectiveSnoozed(member, { now }) === snoozed,
  );
}

/** What a client asks before a grouped thread becomes a captain. `move` is the default answer. */
export interface CaptainGroupOffer {
  readonly title: string;
  readonly message: string;
  readonly move: string;
  readonly alone: string;
  readonly cancel: string;
}

function captainGroupOffer(group: string, count: number, resolve: M): CaptainGroupOffer {
  return {
    title: resolve(msg("Move the rest of the group too?")),
    message: resolve(
      msg`${plural(
        { count },
        {
          one: part`This thread becomes a captain. The other thread in "${{ group }}" can move to it.`,
          other: part`This thread becomes a captain. The other ${{ count }} threads in "${{ group }}" can move to it.`,
        },
      )}`,
    ),
    move: resolve(msg("Move threads")),
    alone: resolve(msg("Only this thread")),
    cancel: resolve(msg("Cancel")),
  };
}

/**
 * Makes a thread a captain. One in a group first asks whether the rest of the group moves to it.
 * Resolves to whether the thread became a captain; false also when the user cancels.
 */
export async function makeCaptain<Thread extends GroupedThread>(
  input: {
    readonly ref: ScopedThreadRef;
    readonly readThreads: () => ReadonlyArray<Thread>;
    readonly claims: ReadonlySet<EnvironmentId>;
    /** Null cancels. */
    readonly ask: (offer: CaptainGroupOffer) => Promise<"move" | "alone" | null>;
    readonly promote: () => Promise<boolean>;
    readonly move: (threads: ReadonlyArray<Thread>) => void;
  },
  resolve: M,
): Promise<boolean> {
  const { environmentId, threadId } = input.ref;
  const read = () => {
    const threads = input.readThreads();
    const thread = threads.find(
      ({ environmentId: env, id }) => id === threadId && env === environmentId,
    );
    // oxlint-disable-next-line effecttsgo/global-date -- a user action reads the clock to tell snoozed threads
    const now = new Date().toISOString();
    return {
      group: thread?.group,
      others:
        thread === undefined ? [] : groupThreadsForNewCaptain(thread, threads, now, input.claims),
    };
  };
  const { group, others } = read();
  if (group == null || others.length === 0) return input.promote();
  const answer = await input.ask(captainGroupOffer(group.name, others.length, resolve));
  if (answer === null) return false;
  if (!(await input.promote())) return false;
  if (answer === "move") {
    // Only what the user was asked about and is still in that group.
    const offered = threadKeys(others);
    const current = read();
    const moving =
      current.group?.id === group.id
        ? current.others.filter(({ environmentId, id }) =>
            offered.has(threadKey({ environmentId, threadId: id })),
          )
        : [];
    if (moving.length > 0) input.move(moving);
  }
  return true;
}

/**
 * Moves threads to a captain, or takes them back, for clients that show one undo notice and one
 * alert at a time. The notice undoes every move that went through.
 */
export async function moveThreadsWithOneUndo(
  threads: ReadonlyArray<ScopedThreadRef>,
  move: CaptainMove,
  client: {
    readonly moves: CaptainMoveClient;
    readonly alert: (title: string, message: string) => void;
    readonly showUndo: (notice: {
      readonly action: "MovedToCaptain" | "RemovedFromCaptain";
      readonly sequence: number;
      readonly claim: ReturnType<typeof ThreadUndo.begin>;
      readonly undo: () => Promise<void>;
    }) => void;
  },
  resolve: M,
): Promise<void> {
  const moves = "to" in move;
  const sequence = ThreadUndo.nextSequence();
  const send = async (batch: ReadonlyArray<ScopedThreadRef>, direction: CaptainMove) => {
    const results = await sendCaptainMoves(batch, direction, client.moves);
    const failure = results.find(
      (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
    );
    if (failure?._tag === "Failure") {
      client.alert(
        "from" in direction
          ? resolve(msg("Could not remove the thread from the captain"))
          : resolve(msg("Could not move the thread to the captain")),
        errorDisplayMessage(squashAtomCommandFailure(failure), resolve) ??
          resolve(msg("Check the connection and try again.")),
      );
    }
    return new Set(batch.filter((_, index) => results[index]?._tag === "Success"));
  };
  const claims = threads.map((thread) => ({
    thread,
    claim: ThreadUndo.begin("captain", `${thread.environmentId}:${thread.threadId}`),
  }));
  const moved = await send(threads, move);
  for (const { thread, claim } of claims) if (!moved.has(thread)) claim.finish();
  let live = claims.filter(({ thread }) => moved.has(thread));
  if (live.length === 0) return;
  client.showUndo({
    action: moves ? "MovedToCaptain" : "RemovedFromCaptain",
    sequence,
    claim: {
      sequence,
      isCurrent: () => live.some(({ claim }) => claim.isCurrent()),
      finish: () => {
        // The notice finishes its claim before it undoes.
        live = live.filter(({ claim }) => claim.isCurrent());
        for (const { claim } of live) claim.finish();
      },
    },
    undo: async () => {
      await send(
        live.map(({ thread }) => thread),
        moves ? { from: move.to } : { to: move.from },
      );
    },
  });
}

/**
 * The menu entry that moves threads to a captain, null with none to move to. With one captain the
 * entry names it and is the move.
 */
export function captainMoveMenu(captains: ReadonlyArray<ListedCaptain>, resolve: M) {
  const choices = captains.map(({ id, title }) => ({ id: `captain:${id}` as const, title }));
  const [first] = choices;
  if (first === undefined) return null;
  const single = choices.length === 1;
  return {
    id: single ? first.id : ("captains" as const),
    title: single
      ? resolve(msg`Move to ${{ captain: captains[0]!.title }}`)
      : resolve(msg("Move to captain")),
    choices: single ? [] : choices,
  };
}

/** The captain a menu entry of `captainMoveMenu` names. It can be gone since the menu opened. */
export const captainOfMenu = (action: string, captains: ReadonlyArray<ListedCaptain>) =>
  captains.find(({ id }) => action === `captain:${id}`);

/**
 * The captain on another machine that took this thread over, which its user can always undo, also
 * when that captain is gone.
 */
export const linkedCaptainOf = (thread: {
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"] | null;
}): ScopedThreadRef | null =>
  thread.delegatedFrom?.claimId === undefined
    ? null
    : {
        environmentId: thread.delegatedFrom.environmentId,
        threadId: thread.delegatedFrom.threadId,
      };

/** Whether this captain can give the thread back: one it runs itself, not one of a thread it runs. */
export const canRemoveFromCaptain = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource" | "delegatedFrom">,
  captainThreadId: ThreadId,
): boolean =>
  linkedCaptainOf(thread)?.threadId === captainThreadId || isRunHereBy(thread, captainThreadId);

const isRunHereBy = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource">,
  captainThreadId: ThreadId,
): boolean =>
  thread.lineage.relationshipToParent === "subagent" &&
  thread.lineage.parentThreadId === captainThreadId &&
  thread.lineage.workflowStep !== true &&
  !isProviderNativeSubagentThread(thread);

type Row = OrchestrationV2ProjectedTurnItem;

/** Cards only the user can answer, failures, and the user's own Stop: T3 shows these, not the captain. */
const SHOWN_TYPES: ReadonlySet<Row["item"]["type"]> = new Set([
  "error",
  "feedback_request",
  "handoff_request",
  "link_request",
  "run_interrupt_request",
  "secret_request",
]);

function isShownByCaptain({ item }: Row, promotedAtMs: number): boolean {
  if (DateTime.toEpochMillis(item.startedAt ?? item.updatedAt) < promotedAtMs) return true;
  switch (item.type) {
    case "user_message":
      return item.createdBy === "user";
    case "dynamic_tool":
      return item.status === "completed" && sentMessageFromToolItem(item) !== undefined;
    case "system_notice":
      // A move that was undone before the captain heard of it leaves a cancelled marker.
      return item.id.startsWith(CAPTAIN_ROLE_ITEM_PREFIX) && item.status !== "cancelled";
    // A lost session is handed to the same model again, which changes nothing for the user.
    case "handoff":
      return (
        item.fromProviderInstanceIds.some((id) => id !== item.toProviderInstanceId) ||
        item.fromModelSelections?.some(({ model }) => model !== item.toModel) === true
      );
    default:
      return SHOWN_TYPES.has(item.type);
  }
}

// Feeds reuse their last build while they get the same array, so the same rows give the same one.
const selected = new WeakMap<
  ReadonlyArray<Row>,
  { readonly promotedAt: string; readonly shown: ReadonlyArray<Row> }
>();

/**
 * The conversation a captain's user sees: everything from before the promotion, then only what the
 * user wrote and what the captain sent with `message_user`.
 */
export function selectCaptainConversation(
  rows: ReadonlyArray<Row>,
  captain: ThreadCaptain | null | undefined,
): ReadonlyArray<Row> {
  if (captain == null) return rows;
  const previous = selected.get(rows);
  if (previous?.promotedAt === captain.promotedAt) return previous.shown;
  const promotedAtMs = Date.parse(captain.promotedAt);
  const shown = rows.filter((row) => isShownByCaptain(row, promotedAtMs));
  selected.set(rows, { promotedAt: captain.promotedAt, shown });
  return shown;
}

/**
 * Whether the user's last message still has no answer below it. One from before the promotion
 * was not the captain's to answer, so the marker of a role change ends the search too. Schedules
 * and commands such as /compact want no answer.
 */
function awaitsReply(shown: ReadonlyArray<Row>): boolean {
  const last = shown.findLast(
    ({ item }) =>
      (item.type === "user_message" && awaitsCaptainReply(item)) ||
      item.type === "dynamic_tool" ||
      (item.type === "system_notice" && item.captainThread === undefined),
  );
  return last?.item.type === "user_message";
}

/** What the captain is doing to its threads: its last step since anyone spoke. Null for other work. */
function captainActivity(rows: ReadonlyArray<Row>, resolve: M): string | null {
  // Markers of what happened to its threads belong to no turn and can land in the middle of one.
  const runId = rows.findLast(({ item }) => item.type !== "system_notice")?.item.runId;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { item } = rows[index]!;
    if (item.type === "system_notice") continue;
    if (item.runId !== runId) return null;
    switch (item.type) {
      case "user_message":
      case "notification":
        return null;
      case "command_execution":
      case "file_change":
      case "file_search":
      case "web_search":
        return null;
      case "dynamic_tool":
        if (sentMessageFromToolItem(item) !== undefined) return null;
        switch (resolveT3McpToolDefinition(item.toolName, item.input)?.summaryAction) {
          case "delegate":
            return resolve(msg("Starting a thread"));
          case "thread-send":
            return resolve(msg("Messaging a thread"));
          case "task-status":
          case "thread-read":
          case "thread-wait":
            return resolve(msg("Checking on a thread"));
          case "task-cancel":
          case "thread-interrupt":
            return resolve(msg("Stopping a thread"));
          default:
            return null;
        }
    }
  }
  return null;
}

export type CaptainStatus =
  /** In a turn. No label while it only writes its reply; `step` is set only while it acts on a thread. */
  | { readonly kind: "working"; readonly label: string | null; readonly step: string | null }
  /** Its turn is over, but threads it started are at work or need the user. */
  | { readonly kind: "threads"; readonly label: string; readonly needsYou: boolean }
  /** Its turn ended without an answer to the user. */
  | { readonly kind: "unanswered" };

/**
 * What stands below a captain's conversation. Its work is hidden, so this is all that says it is
 * still busy, from the user's message until the last thread is done.
 */
export function captainStatus(
  input: {
    readonly rows: ReadonlyArray<Row>;
    readonly shown: ReadonlyArray<Row>;
    /** The user's message is on its way and not in `rows` yet. */
    readonly sending: boolean;
    readonly working: boolean;
    readonly counts: CaptainCounts;
  },
  resolve: M,
): CaptainStatus | null {
  const awaiting = input.sending || awaitsReply(input.shown);
  if (input.working) {
    const step = input.sending ? null : captainActivity(input.rows, resolve);
    return { kind: "working", label: step ?? (awaiting ? null : resolve(msg("Working"))), step };
  }
  if (awaiting) return { kind: "unanswered" };
  const label = captainCountsText(input.counts, resolve);
  return label === null
    ? null
    : { kind: "threads", label, needsYou: input.counts.asks || input.counts.needsYou > 0 };
}

/** The status in words, for clients that show a line of text and for screen readers. */
export function captainStatusText(status: CaptainStatus, resolve: M): string {
  if (status.kind === "unanswered") {
    return resolve(msg("The captain stopped without answering."));
  }
  return status.label ?? resolve(msg("Writing a reply"));
}

/** How long a captain may take to settle its thread's question before the user is asked. */
const CAPTAIN_ANSWER_MS = 30_000;

type RequestOf<Kind extends string, Detail> = {
  readonly kind: Kind;
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
} & Detail;

/** Something only the user can settle, asked by a thread the captain runs. */
export type CaptainRequest =
  | RequestOf<"approval", { readonly approval: ThreadPendingApproval }>
  | RequestOf<"question", { readonly question: ThreadPendingUserInput }>
  | RequestOf<"secret", { readonly item: SecretRequestItem }>
  | RequestOf<"link", { readonly item: LinkRequestItem }>
  /** The thread waits for the user to do something elsewhere, such as finish a sign-in. */
  | RequestOf<"action", { readonly text: string | null }>;

/** A question the captain asked without waiting has its card among its threads' requests. */
const isOwnQuestion = (question: ThreadPendingUserInput) => question.responseMode === "message";

/** The questions of a captain that take its composer's place: those its turn waits for. */
export const composerQuestions = <Question extends ThreadPendingUserInput>(
  questions: ReadonlyArray<Question>,
): Question[] => questions.filter((question) => !isOwnQuestion(question));

/** Whether the captain itself, not one of its threads, asks this. */
export const isCaptainsOwn = (request: CaptainRequest, captain: ScopedThreadRef) =>
  request.thread.id === captain.threadId && request.thread.environmentId === captain.environmentId;

const isSameThread = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
  left.id === right.id && left.environmentId === right.environmentId;

const sameItems = <T>(left: ReadonlyArray<T>, right: ReadonlyArray<T>) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

/**
 * What a captain's threads need from the user, for its chat, its list and its sidebar card alike.
 * The captain gets the first go at a thread's question. A thread that reached the user stays with
 * them until it needs nothing, so a card never leaves while they answer it.
 */
export function createCaptainRequestAtoms(input: {
  readonly captainThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly quietThreadAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadStructure | null>;
  readonly assistantMessageTextAtom: (
    ref: ScopedThreadRef,
    itemId: string,
  ) => Atom.Atom<string | null>;
}) {
  const threadsFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      let nextChangeMs = Number.POSITIVE_INFINITY;
      const asking = get(input.captainThreadInputsAtom(parseThreadKey(key))).filter((child) => {
        const { environmentId, delegatedFrom } = child;
        const request = child.source.pendingRuntimeRequest;
        if (request === null || request.kind !== "user_input" || request.userOnly === true) {
          return true;
        }
        // Its summary names one request. A newer one must not hide what the user already sees.
        if (previous.some((old) => isSameThread(old, child))) return true;
        const threadId = child.lineage.parentThreadId;
        const parentRef = delegatedFrom ?? (threadId === null ? null : { environmentId, threadId });
        const parent = parentRef === null ? null : get(input.threadShellAtom(parentRef));
        const askAtMs = DateTime.toEpochMillis(request.createdAt) + CAPTAIN_ANSWER_MS;
        if (
          // oxlint-disable-next-line effecttsgo/global-date -- atom read functions are synchronous
          askAtMs > Date.now() &&
          parent !== null &&
          isAnsweringChildQuestion(parent.source, request.createdAt)
        ) {
          nextChangeMs = Math.min(nextChangeMs, askAtMs);
          return false;
        }
        return true;
      });
      // One that joins goes last, so the card the user looks at stays in front.
      const known = previous.flatMap(
        (old) => asking.find((thread) => isSameThread(thread, old)) ?? [],
      );
      const next = [...known, ...asking.filter((thread) => !known.includes(thread))];
      if (Number.isFinite(nextChangeMs)) {
        get.addFinalizer(deadlineStore(nextChangeMs).subscribe(() => get.refreshSelf()));
      }
      if (sameItems(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`captain-request-threads:${key}`));
  });

  const requestsFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<CaptainRequest> = [];
    return Atom.make((get) => {
      const captainRef = parseThreadKey(key);
      const captain = get(input.threadShellAtom(captainRef));
      const captainRequests = get(input.pendingRequestsAtom(captainRef));
      const own =
        captain === null
          ? []
          : captainRequests === null
            ? previous.filter((request) => isCaptainsOwn(request, captainRef))
            : captainRequests.userInputs.filter(isOwnQuestion).map((question) => ({
                kind: "question" as const,
                key: `${key}:${question.requestId}`,
                thread: captain,
                question,
              }));
      // Only threads that ask for something need a detail subscription.
      const asked = get(threadsFamily(key)).flatMap((thread): ReadonlyArray<CaptainRequest> => {
        const ref = { environmentId: thread.environmentId, threadId: thread.id };
        const of = (id: string) => ({ key: `${threadKey(ref)}:${id}`, thread });
        const pending = get(input.pendingRequestsAtom(ref));
        const structure = get(input.quietThreadAtom(ref))?.projection;
        const requests: ReadonlyArray<CaptainRequest> = [
          ...(pending?.approvals ?? []).map((approval) => ({
            kind: "approval" as const,
            ...of(approval.requestId),
            approval,
          })),
          ...(pending?.userInputs ?? []).map((question) => ({
            kind: "question" as const,
            ...of(question.requestId),
            question,
          })),
          ...(thread.source.pendingRuntimeRequest?.userOnly !== true
            ? []
            : (structure?.turnItems ?? []).flatMap((item): ReadonlyArray<CaptainRequest> =>
                item.status !== "waiting"
                  ? []
                  : item.type === "secret_request"
                    ? [{ kind: "secret", ...of(item.id), item }]
                    : item.type === "link_request"
                      ? [{ kind: "link", ...of(item.id), item }]
                      : [],
              )),
        ];
        // A detail that reloads must not take the card away.
        if (pending === null) return previous.filter((request) => request.thread.id === thread.id);
        const wait = thread.source.pendingBackgroundTasks?.find((task) => task.needsUserAction);
        if (requests.length > 0 || wait === undefined) return requests;
        // The agent's last words say what it waits for; its shell leaves them out.
        const said = structure?.turnItems.findLast((item) => item.type === "assistant_message");
        const text = said === undefined ? null : get(input.assistantMessageTextAtom(ref, said.id));
        return [
          { kind: "action", ...of("action"), text: text?.trim() || (wait.description ?? null) },
        ];
      });
      // A request keeps its place, so one that loads or arrives later cannot replace the card
      // somebody is answering.
      const byKey = new Map([...own, ...asked].map((request) => [request.key, request] as const));
      const reused = previous.flatMap((old) => {
        const request = byKey.get(old.key);
        byKey.delete(old.key);
        return request === undefined ? [] : [sameRequest(old, request) ? old : request];
      });
      reused.push(...byKey.values());
      if (sameItems(previous, reused)) return previous;
      previous = reused;
      return reused;
    }).pipe(Atom.withLabel(`captain-requests:${key}`));
  });

  const shownFamily = Atom.family((key: string) => {
    let applied: PickedCaptainRequest | undefined;
    let shown: ShownCaptainRequest = { index: 0, request: undefined, folded: false };
    return Atom.make((get) => {
      const requests = get(requestsFamily(key));
      const picked = get(pickedCaptainRequestsAtom)[key];
      let requestKey = shown.request?.key;
      let { folded } = shown;
      if (picked !== undefined && picked !== applied) {
        const target = requests.find(
          (request) => request.key === picked.key || requestThreadKey(request) === picked.key,
        );
        // A pick holds for one request. It waits only while its thread's detail loads.
        const loads = get(threadsFamily(key)).some(
          ({ environmentId, id }) => threadKey({ environmentId, threadId: id }) === picked.key,
        );
        if (target !== undefined || !loads) applied = picked;
        if (target !== undefined) {
          requestKey = target.key;
          folded = picked.folded;
        }
      }
      let index = requests.findIndex((request) => request.key === requestKey);
      if (index === -1) {
        index = Math.max(0, Math.min(shown.index, requests.length - 1));
        folded = false;
      }
      const request = requests[index];
      if (shown.index !== index || shown.request !== request || shown.folded !== folded) {
        shown = { index, request, folded };
      }
      return shown;
    }).pipe(Atom.withLabel(`captain-shown-request:${key}`));
  });

  return {
    /** The request the card shows. It stays until it is settled or the user picks another. */
    shownCaptainRequestAtom: (ref: ScopedThreadRef) => shownFamily(threadKey(ref)),
    /** The threads that need the user now. Reads only their summaries. */
    captainRequestThreadsAtom: (ref: ScopedThreadRef) => threadsFamily(threadKey(ref)),
    /** Everything those threads ask, in full. */
    captainRequestsAtom: (ref: ScopedThreadRef) => requestsFamily(threadKey(ref)),
  };
}

interface PickedCaptainRequest {
  readonly key: string;
  readonly folded: boolean;
}

interface ShownCaptainRequest {
  readonly index: number;
  readonly request: CaptainRequest | undefined;
  readonly folded: boolean;
}

const requestThreadKey = ({ thread }: CaptainRequest) =>
  threadKey({ environmentId: thread.environmentId, threadId: thread.id });

/** What the user last did with each captain's card: its first request shows until they pick one. */
const pickedCaptainRequestsAtom = Atom.make<Readonly<Record<string, PickedCaptainRequest>>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("captain-picked-requests"));

export const pickCaptainRequest = (
  registry: Pick<AtomRegistry.AtomRegistry, "update">,
  captain: ScopedThreadRef,
  /** The key of a request, or of a thread for the first thing it asks. */
  key: string,
  folded = false,
) =>
  registry.update(pickedCaptainRequestsAtom, (picked) => ({
    ...picked,
    [threadKey(captain)]: { key, folded },
  }));

/** A secret or link request as the timeline item its card is drawn from. */
export const captainRequestRow = (
  request: Extract<CaptainRequest, { readonly kind: "secret" | "link" }>,
): Row => ({
  position: 0,
  visibility: "local",
  sourceThreadId: request.thread.id,
  sourceItemId: request.item.id,
  item: request.item,
});

/** The captain that runs a thread, directly or through one of its threads. Null for other threads. */
export function createRunningCaptainAtom(input: {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  const family = Atom.family((key: string) =>
    Atom.make((get) => {
      const seen = new Set<string>();
      let ref = parseThreadKey(key);
      while (!seen.has(threadKey(ref))) {
        seen.add(threadKey(ref));
        const thread = get(input.threadShellAtom(ref));
        if (thread === null) return null;
        const { lineage, delegatedFrom, environmentId } = thread;
        const threadId = lineage.parentThreadId;
        const parent =
          delegatedFrom ??
          (lineage.relationshipToParent === "subagent" && threadId !== null
            ? { environmentId, threadId }
            : null);
        if (parent === null) return null;
        // The top of the tree still answers when a thread between it and this one is gone.
        for (const up of [parent, { environmentId, threadId: lineage.rootThreadId }]) {
          const shell = get(input.threadShellAtom(up));
          if (shell?.captain) return shell;
        }
        ref = parent;
      }
      return null;
    }).pipe(Atom.withLabel(`running-captain:${key}`)),
  );
  return (ref: ScopedThreadRef) => family(threadKey(ref));
}

/** The request a thread's row stands for: the first one it has. */
export function captainRequestsByThread(
  requests: ReadonlyArray<CaptainRequest>,
): ReadonlyMap<string, CaptainRequest> {
  const byThread = new Map<string, CaptainRequest>();
  for (const request of requests) {
    const key = requestThreadKey(request);
    if (!byThread.has(key)) byThread.set(key, request);
  }
  return byThread;
}

/** The key of the thread a row stands for, which may run in a linked environment. */
export function captainRowThreadKey(
  row: Pick<ThreadSubagentOverviewRow, "childThreadId" | "subagent" | "rawSubagent">,
  environmentId: EnvironmentId,
): string | null {
  if (row.childThreadId !== null) {
    return threadKey({ environmentId, threadId: row.childThreadId });
  }
  const remote = (row.rawSubagent ?? row.subagent)?.remoteChild;
  return remote === undefined
    ? null
    : threadKey({ environmentId: remote.environmentId, threadId: remote.threadId });
}

/** The thread a captain's row can give back to the user, or null. */
export function captainRowRemoval(
  row: Pick<ThreadSubagentOverviewRow, "childShell" | "subagent" | "rawSubagent">,
  captain: ScopedThreadRef,
): ScopedThreadRef | null {
  if (row.childShell !== null) {
    return canRemoveFromCaptain(row.childShell, captain.threadId)
      ? { environmentId: captain.environmentId, threadId: row.childShell.id }
      : null;
  }
  const remote = (row.rawSubagent ?? row.subagent)?.remoteChild;
  return remote?.claimId === undefined
    ? null
    : { environmentId: remote.environmentId, threadId: remote.threadId };
}

/** What a request asks, for the one line its thread has in the captain's list. */
export function captainRequestText(request: CaptainRequest, resolve: M): string {
  switch (request.kind) {
    case "approval":
      return request.approval.detail || request.approval.reason || request.approval.requestKind;
    case "question":
      return request.question.questions[0]?.question ?? "";
    case "action":
      return (
        request.text ??
        resolve(msg("It waits for something you do outside T3 Code. Open the thread for details."))
      );
    case "secret":
      return request.item.label;
    case "link":
      return request.item.reason;
  }
}

function sameRequest(left: CaptainRequest, right: CaptainRequest): boolean {
  if (
    left.key !== right.key ||
    left.thread.title !== right.thread.title ||
    // An answer names the provider only when it differs from the thread's.
    left.thread.modelSelection.instanceId !== right.thread.modelSelection.instanceId
  ) {
    return false;
  }
  switch (left.kind) {
    case "approval":
      return right.kind === "approval" && left.approval === right.approval;
    case "question":
      return right.kind === "question" && left.question === right.question;
    case "action":
      return right.kind === "action" && left.text === right.text;
    default:
      return right.kind === left.kind && left.item === right.item;
  }
}

export interface CaptainCounts {
  /** The captain itself asks something. */
  readonly asks: boolean;
  /** Threads that need the user. */
  readonly needsYou: number;
  readonly working: number;
}

/** A thread that waits for the user is still running, so it is taken out of the working ones. */
export function captainCounts(
  captain: Pick<EnvironmentThreadShell, "id" | "runningSubagentCount" | "hasPendingUserInput">,
  needsYou: ReadonlyArray<EnvironmentThreadShell>,
): CaptainCounts {
  const held = needsYou.filter(
    (thread) =>
      (thread.lineage.parentThreadId === captain.id ||
        thread.delegatedFrom?.threadId === captain.id) &&
      thread.source.activityRunStatus != null,
  ).length;
  return {
    asks: captain.hasPendingUserInput,
    needsYou: needsYou.length,
    working: Math.max(0, (captain.runningSubagentCount ?? 0) - held),
  };
}

/** The same words in the sidebar and the chat: "Needs your answer · 1 thread needs you · 2 working". */
export function captainCountsText(counts: CaptainCounts, resolve: M): string | null {
  const needs: string[] = [];
  if (counts.asks) needs.push(resolve(msg("Needs your answer")));
  if (counts.needsYou > 0) {
    needs.push(
      resolve(
        msg`${plural(
          { count: counts.needsYou },
          {
            one: part`${{ count: counts.needsYou }} thread needs you`,
            other: part`${{ count: counts.needsYou }} threads need you`,
          },
        )}`,
      ),
    );
  }
  if (counts.working === 0) return needs.length === 0 ? null : needs.join(" · ");
  if (counts.needsYou > 0) {
    needs.push(
      resolve(
        msg({ context: "a number of threads" })`${{ count: String(counts.working) }} working`,
      ),
    );
  } else {
    needs.push(
      resolve(
        msg`${plural(
          { count: counts.working },
          {
            one: part`${{ count: counts.working }} thread working`,
            other: part`${{ count: counts.working }} threads working`,
          },
        )}`,
      ),
    );
  }
  return needs.join(" · ");
}

/** A thread a captain has at work. */
export interface CaptainWorker extends ScopedThreadRef {
  readonly since: string | null;
}

export interface CaptainWork {
  /** When the oldest of its threads at work started. */
  readonly since: string | null;
  readonly any: boolean;
}

/** What a captain's row says of its threads at work. One that waits for the user is not. */
export function captainWork(
  workers: ReadonlyArray<CaptainWorker>,
  needsYou: ReadonlyArray<EnvironmentThreadShell>,
): CaptainWork {
  const waiting = threadKeys(needsYou);
  const working = workers.filter((worker) => !waiting.has(threadKey(worker)));
  const starts = working.flatMap(({ since }) => (since === null ? [] : [since])).sort();
  return { since: starts[0] ?? null, any: working.length > 0 };
}

/**
 * A captain between turns still works through its threads, so its row reads Working. Its next turn
 * counts from the user's request, so the time between turns does too.
 */
export function captainRowStatus(
  status: ThreadListStatus,
  captain: Pick<EnvironmentThreadShell, "latestRun" | "latestUserMessageAt" | "runtime">,
  work: CaptainWork,
): { readonly status: ThreadListStatus; readonly workingSince: string | null } {
  const own = status === "working" || status === "preparing";
  if (!own && !(work.any && (status === "waiting" || status === "ready"))) {
    return { status, workingSince: null };
  }
  const turnEnd = captain.latestRun?.completedAt;
  // Work that began after the captain's last turn is not from that request.
  const requested =
    turnEnd != null && work.since !== null && work.since <= turnEnd
      ? captain.latestUserMessageAt
      : null;
  const starts = [own ? resolveThreadWorkingStartedAt(captain) : requested, work.since];
  const [workingSince = null] = starts.filter((start) => start !== null).sort();
  return { status: own ? status : "working", workingSince };
}

/** The line under a captain's title on a phone: its own words, else what its threads are doing. */
export function captainRowLine(
  captain: Parameters<typeof captainCounts>[0] & Pick<EnvironmentThreadShell, "captain">,
  needsYou: ReadonlyArray<EnvironmentThreadShell>,
  resolve: M,
): { readonly text: string; readonly working: number } | null {
  if (!captain.captain) return null;
  const counts = captainCounts(captain, needsYou);
  const { status } = captain.captain;
  if (status !== undefined) return { text: status, working: counts.working };
  const text = captainCountsText(counts, resolve);
  return text === null ? null : { text, working: 0 };
}

export const CAPTAIN_THREAD_GROUPS = [
  "needsYou",
  "working",
  "waiting",
  "failed",
  "done",
  "stopped",
] as const;
export type CaptainThreadGroup = (typeof CAPTAIN_THREAD_GROUPS)[number];

const threadKeys = (
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "environmentId" | "id">>,
): ReadonlySet<string> =>
  new Set(threads.map(({ environmentId, id }) => threadKey({ environmentId, threadId: id })));

function captainThreadGroup(
  row: ThreadSubagentOverviewRow,
  needsYou: ReadonlySet<string>,
  environmentId: EnvironmentId,
): CaptainThreadGroup {
  const key = captainRowThreadKey(row, environmentId);
  if (key !== null && needsYou.has(key)) return "needsYou";
  // The captain recovers from a failure, so it is not the user's to settle.
  if (row.status === "failed") return "failed";
  if (row.status === "pending" || row.status === "waiting") return "waiting";
  if (row.active) return "working";
  return row.status === "completed" ? "done" : "stopped";
}

/**
 * Sorts a captain's threads by what the user should know about them first. Of the threads those
 * run it keeps the ones still at work, failed or asking: what a thread's subagents finished stays
 * with that thread.
 */
export function groupCaptainThreads(
  rows: ReadonlyArray<ThreadSubagentOverviewRow>,
  requestThreads: ReadonlyArray<Pick<EnvironmentThreadShell, "environmentId" | "id">>,
  environmentId: EnvironmentId,
): ReadonlyMap<CaptainThreadGroup, ReadonlyArray<ThreadSubagentOverviewRow>> {
  const needsYou = threadKeys(requestThreads);
  const groups = new Map<CaptainThreadGroup, ThreadSubagentOverviewRow[]>();
  for (const group of CAPTAIN_THREAD_GROUPS) groups.set(group, []);
  for (const row of rows) {
    const group = captainThreadGroup(row, needsYou, environmentId);
    if (row.depth > 0 && (group === "done" || group === "stopped")) continue;
    groups.get(group)!.push(row);
  }
  // The order their cards have.
  const order = [...needsYou];
  const place = (row: ThreadSubagentOverviewRow) =>
    order.indexOf(captainRowThreadKey(row, environmentId)!);
  groups.get("needsYou")!.sort((a, b) => place(a) - place(b));
  return groups;
}

/** The same rows in the order of the groups, each still above the rows of its own threads. */
export function orderCaptainRows(
  rows: ReadonlyArray<ThreadSubagentOverviewRow>,
  requestThreads: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId,
): ReadonlyArray<ThreadSubagentOverviewRow> {
  const needsYou = threadKeys(requestThreads);
  const trees: { readonly rows: ThreadSubagentOverviewRow[]; rank: number }[] = [];
  for (const row of rows) {
    const rank = CAPTAIN_THREAD_GROUPS.indexOf(captainThreadGroup(row, needsYou, environmentId));
    const tree = trees.at(-1);
    if (row.depth === 0 || tree === undefined) {
      trees.push({ rows: [row], rank });
      continue;
    }
    tree.rows.push(row);
    tree.rank = Math.min(tree.rank, rank);
  }
  return trees.sort((a, b) => a.rank - b.rank).flatMap((tree) => tree.rows);
}

export interface CaptainThreadModel {
  readonly label: string;
  /** Undefined while its machine's providers are unknown. */
  readonly provider: ServerProvider | undefined;
}

type CaptainProjectRow = Pick<
  ThreadSubagentOverviewRow,
  "key" | "childShell" | "childThreadId" | "subagent" | "rawSubagent"
>;

/** The threads a captain runs on other machines. Its rows for them carry no shell. */
export function createLinkedRowThreadsAtom(input: {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  const family = Atom.family((keys: string) =>
    Atom.make((get) =>
      (JSON.parse(keys) as string[]).flatMap(
        (key) => get(input.threadShellAtom(parseThreadKey(key))) ?? [],
      ),
    ).pipe(Atom.withLabel(`captain-linked-threads:${keys}`)),
  );
  return (rows: ReadonlyArray<CaptainProjectRow>) =>
    family(
      JSON.stringify(
        rows.flatMap((row) => {
          const remote = (row.rawSubagent ?? row.subagent)?.remoteChild;
          return row.childThreadId !== null || remote === undefined ? [] : threadKey(remote);
        }),
      ),
    );
}

/**
 * The project each row names, by row key. Empty while a captain and its threads are in one: the
 * same folder of one repository is one project, whichever machine it is on.
 */
export function captainRowProjects<P extends EnvironmentProject>(input: {
  readonly rows: ReadonlyArray<CaptainProjectRow>;
  readonly captain: Pick<EnvironmentThreadShell, "environmentId" | "projectId">;
  readonly linkedThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<P>;
}): ReadonlyMap<string, P> {
  const { captain, linkedThreads, projects } = input;
  const named = new Map<string, P>();
  const projectOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">) =>
    projects.find(
      ({ id, environmentId }) => id === thread.projectId && environmentId === thread.environmentId,
    );
  const home = projectOf(captain);
  if (home === undefined) return named;
  let spans = home.isScratch === true;
  for (const row of input.rows) {
    const key = captainRowThreadKey(row, captain.environmentId);
    const thread =
      row.childShell === null
        ? linkedThreads.find(
            ({ environmentId, id }) => threadKey({ environmentId, threadId: id }) === key,
          )
        : { environmentId: captain.environmentId, projectId: row.childShell.projectId };
    const project = thread && projectOf(thread);
    if (project === undefined || project.isScratch) continue;
    named.set(row.key, project);
    spans ||= project !== home && findSameRepositoryFolderProject(home, [project]) === undefined;
  }
  return spans ? named : new Map();
}

/** The same rows with the name each project has in the thread list. */
export const captainRowProjectTitles = (
  input: Parameters<typeof captainRowProjects>[0],
  settings: ProjectGroupingSettings,
): ReadonlyMap<string, string> =>
  new Map(
    Array.from(captainRowProjects(input), ([key, project]) => [
      key,
      resolveProjectDisplayTitle(project, input.projects, settings),
    ]),
  );

/** The model a captain's thread runs on, by the name its picker has. */
export function captainThreadModel(
  row: Pick<ThreadSubagentOverviewRow, "childShell" | "subagent" | "rawSubagent">,
  providersOf: (
    remoteEnvironmentId: EnvironmentId | undefined,
  ) => ReadonlyArray<ServerProvider> | undefined,
  resolve: M,
): CaptainThreadModel | null {
  const { childShell, subagent } = row;
  const selection = childShell?.modelSelection ?? subagent?.modelSelection;
  const instanceId = selection?.instanceId ?? subagent?.providerInstanceId;
  const provider = providersOf((row.rawSubagent ?? subagent)?.remoteChild?.environmentId)?.find(
    (candidate) => candidate.instanceId === instanceId,
  );
  const { modelLabel, modelSlug } = resolveSubagentMetadata(
    { model: selection?.model ?? subagent?.model ?? null, provider },
    resolve,
  );
  return modelSlug === null ? null : { label: modelLabel, provider };
}

/** The model all of a captain's threads run on, to name once instead of on every row. */
export function sharedCaptainModel(
  models: ReadonlyArray<CaptainThreadModel | null>,
): CaptainThreadModel | null {
  const [first = null] = models;
  if (first === null) return null;
  return models.every(
    (model) => model?.label === first.label && model.provider?.driver === first.provider?.driver,
  )
    ? first
    : null;
}

/**
 * A captain as its row should be read: what its threads need from the user outranks its own work,
 * also after it went back to work.
 */
export function withCaptainRequests<
  Thread extends Pick<EnvironmentThreadShell, "pendingSubagentRequest">,
>(captain: Thread, requestThreads: ReadonlyArray<EnvironmentThreadShell>): Thread {
  if (requestThreads.length === 0 || captain.pendingSubagentRequest != null) return captain;
  const approval = requestThreads.some((thread) => thread.hasPendingApprovals);
  return { ...captain, pendingSubagentRequest: approval ? "approval" : "user_input" };
}
