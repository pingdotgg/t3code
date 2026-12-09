import { isKanbanStep, type KanbanStep } from "./kanbanSteps.logic";
import type { AuthoredMergeRequestSnapshot } from "./mergeRequestFeedback.logic";
import { ModelSelection } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage, type StateStorage } from "../../lib/storage";
import { randomUUID } from "../../lib/utils";
import { isKanbanColumnId, type KanbanColumnId } from "./kanbanBoard.logic";
import { isKanbanCardKind, type KanbanCardKind } from "./kanbanCardTemplates";

/**
 * NoeHarness kanban: cards written by hand (such as a Trello card copied over) and what was
 * changed by hand on any card. Kept on this device only.
 */
export interface KanbanCardImage {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly dataUrl: string;
}

export interface KanbanManualCard {
  readonly id: string;
  readonly title: string;
  readonly notes: string;
  /** Pasted images, already shrunk so the board fits in local storage. */
  readonly images: ReadonlyArray<KanbanCardImage>;
  readonly createdAt: string;
  /** The thread started from this card, as a scoped thread key, once there is one. */
  readonly threadKey: string | null;
  readonly trelloUrl: string | null;
  readonly mergeRequestUrl: string | null;
  /** Set when the card came from a template; it shapes the prompt of the thread it starts. */
  readonly kind: KanbanCardKind | null;
}

export interface KanbanCardOverride {
  /** The column the card was dragged to; it stays there until reset or the thread replies again. */
  readonly column?: KanbanColumnId;
  readonly placedAt?: string;
  readonly archivedAt?: string;
  /** The title an archived thread's card showed: the thread itself leaves the board. */
  readonly archivedTitle?: string;
}

/**
 * `card:<id>` for a manual card, `thread:<scoped thread key>` for a thread's own card and
 * `review:<url>` for a review request.
 */
export type KanbanCardKey = `card:${string}` | `thread:${string}` | `review:${string}`;

export const manualCardKey = (id: string): KanbanCardKey => `card:${id}`;
export const threadCardKey = (threadKey: string): KanbanCardKey => `thread:${threadKey}`;

export interface KanbanCardContent {
  readonly title: string;
  readonly notes: string;
  readonly images: ReadonlyArray<KanbanCardImage>;
  readonly trelloUrl: string | null;
  readonly mergeRequestUrl: string | null;
  readonly kind?: KanbanCardKind | null;
}

/** The trimmed link when it is an http(s) URL, null when empty, undefined when invalid. */
export function parseKanbanCardUrl(input: string): string | null | undefined {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const decodeCardUrl = (value: unknown): string | null =>
  typeof value === "string" ? (parseKanbanCardUrl(value) ?? null) : null;

/** A project's key in `baseBranchByProject`. */
export const kanbanProjectKey = (project: {
  readonly environmentId: string;
  readonly id: string;
}): string => `${project.environmentId}:${project.id}`;

/** The coordinator's No project thread; `draftId` until its first message is sent. */
export interface KanbanCoordinatorRef {
  readonly environmentId: string;
  readonly threadId: string;
  readonly draftId: string | null;
}

/** A hidden thread the board's AI answers in: `board` for the bar, `card:<id>` per card. */
export interface KanbanAssistantThread {
  readonly environmentId: string;
  readonly threadId: string;
  /** The last reply already acted on, so a reply is applied once. */
  readonly handledReplyId: string | null;
}

/** What the board history records and restores. */
export interface KanbanBoardState {
  readonly cards: ReadonlyArray<KanbanManualCard>;
  readonly overrides: Readonly<Record<string, KanbanCardOverride>>;
}

interface KanbanStoreState {
  readonly cards: ReadonlyArray<KanbanManualCard>;
  readonly coordinator: KanbanCoordinatorRef | null;
  setCoordinator: (coordinator: KanbanCoordinatorRef | null) => void;
  readonly overrides: Readonly<Record<string, KanbanCardOverride>>;
  /** The model the board's AI answers with; null until the user picks one. */
  readonly assistantModel: ModelSelection | null;
  setAssistantModel: (model: ModelSelection) => void;
  readonly assistantThreads: Readonly<Record<string, KanbanAssistantThread>>;
  setAssistantThread: (slot: string, thread: KanbanAssistantThread | null) => void;
  markAssistantReplyHandled: (slot: string, replyId: string) => void;
  restoreBoard: (state: KanbanBoardState) => void;
  /** Per project, the branch a thread started from a card bases its worktree on. */
  readonly baseBranchByProject: Readonly<Record<string, string>>;
  setProjectBaseBranch: (projectKey: string, branch: string | null) => void;
  /** Worktrees the user kept or removed after their card was archived or merged: no more asking. */
  readonly settledWorktrees: Readonly<Record<string, true>>;
  /** Worktrees whose merged request was already announced, so it is announced once. */
  readonly announcedMerges: Readonly<Record<string, true>>;
  announceMerges: (worktreePaths: ReadonlyArray<string>) => void;
  settleWorktree: (worktreePath: string) => void;
  /** To review shows only requests with one of these labels; none shows them all. */
  readonly reviewLabels: ReadonlyArray<string>;
  setReviewLabels: (labels: ReadonlyArray<string>) => void;
  /** The first message of a review thread; null keeps the default. */
  readonly reviewPromptTemplate: string | null;
  setReviewPromptTemplate: (template: string | null) => void;
  /** Start review also asks for desktop and phone screenshots of the pages the request touches. */
  readonly reviewScreenshots: boolean;
  setReviewScreenshots: (enabled: boolean) => void;
  /** Plain summaries of merge requests, by URL, kept while the request is unchanged. */
  readonly mergeRequestSummaries: Readonly<Record<string, KanbanMergeRequestSummary>>;
  saveMergeRequestSummary: (url: string, summary: KanbanMergeRequestSummary) => void;
  /** What the user last saw of each of their own open requests, by URL. */
  readonly authoredSnapshots: Readonly<Record<string, AuthoredMergeRequestSnapshot>>;
  setAuthoredSnapshots: (snapshots: Readonly<Record<string, AuthoredMergeRequestSnapshot>>) => void;
  /** Feedback on the user's requests they have not looked at yet, by URL. */
  readonly mergeRequestFeedback: Readonly<Record<string, KanbanMergeRequestFeedback>>;
  addMergeRequestFeedback: (url: string, feedback: KanbanMergeRequestFeedback) => void;
  clearMergeRequestFeedback: (urls: ReadonlyArray<string>) => void;
  /** NoeHarness's own source checkout, as a project, and an upstream update being prepared in it. */
  readonly forkSource: KanbanProjectRef | null;
  readonly forkUpdate: KanbanForkUpdate | null;
  setForkSource: (source: KanbanProjectRef | null) => void;
  setForkUpdate: (update: KanbanForkUpdate | null) => void;
  /** Steps the user set by hand on cards, by card key; the rest follow the card's state. */
  readonly cardSteps: Readonly<Record<string, KanbanStep>>;
  setCardStep: (key: KanbanCardKey, step: KanbanStep | null) => void;
  /** What happened to the user's work, newest first, for the board's Activity tab. */
  readonly activity: ReadonlyArray<KanbanActivityEntry>;
  /** When the user last opened the Activity tab. */
  readonly activitySeenAt: string | null;
  /** The last visit to Activity on an earlier day: the "since yesterday" recap starts there. */
  readonly activityRecapSince: string | null;
  recordActivity: (entry: Omit<KanbanActivityEntry, "id" | "at">) => void;
  markActivitySeen: () => void;
  clearActivity: () => void;
  /** Adds a card to Backlog, or to `column` as if it were dragged there. */
  addCard: (input: KanbanCardContent, column?: KanbanColumnId) => string;
  updateCard: (id: string, input: KanbanCardContent) => void;
  linkThread: (id: string, threadKey: string) => void;
  /** Gives a thread's own card editable content: a manual card that follows the thread. */
  adoptThreadCard: (threadKey: string, content: KanbanCardContent) => void;
  deleteCard: (id: string) => void;
  moveCard: (key: KanbanCardKey, column: KanbanColumnId) => void;
  resetColumn: (key: KanbanCardKey) => void;
  archiveCard: (key: KanbanCardKey, title?: string) => void;
  unarchiveCard: (key: KanbanCardKey) => void;
}

function withOverride(
  overrides: Readonly<Record<string, KanbanCardOverride>>,
  key: KanbanCardKey,
  update: (current: KanbanCardOverride) => KanbanCardOverride,
): Readonly<Record<string, KanbanCardOverride>> {
  const next = update(overrides[key] ?? {});
  const { [key]: _removed, ...rest } = overrides;
  return next.column === undefined && next.archivedAt === undefined
    ? rest
    : { ...rest, [key]: next };
}

function decodeCardImage(value: unknown): KanbanCardImage | null {
  if (typeof value !== "object" || value === null) return null;
  const image = value as Record<string, unknown>;
  if (
    typeof image.name !== "string" ||
    typeof image.mimeType !== "string" ||
    typeof image.dataUrl !== "string" ||
    !image.dataUrl.startsWith("data:image/")
  ) {
    return null;
  }
  return {
    id: typeof image.id === "string" ? image.id : randomUUID(),
    name: image.name,
    mimeType: image.mimeType,
    dataUrl: image.dataUrl,
  };
}

/** Cards saved before images existed come back with none. */
function decodeManualCard(value: unknown): KanbanManualCard | null {
  if (typeof value !== "object" || value === null) return null;
  const card = value as Record<string, unknown>;
  if (
    typeof card.id !== "string" ||
    typeof card.title !== "string" ||
    typeof card.notes !== "string" ||
    typeof card.createdAt !== "string" ||
    (card.threadKey !== null && typeof card.threadKey !== "string")
  ) {
    return null;
  }
  return {
    id: card.id,
    title: card.title,
    notes: card.notes,
    images: Array.isArray(card.images)
      ? card.images.flatMap((entry) => {
          const image = decodeCardImage(entry);
          return image === null ? [] : [image];
        })
      : [],
    createdAt: card.createdAt,
    threadKey: card.threadKey,
    trelloUrl: decodeCardUrl(card.trelloUrl),
    mergeRequestUrl: decodeCardUrl(card.mergeRequestUrl),
    kind: isKanbanCardKind(card.kind) ? card.kind : null,
  };
}

function decodeManualCards(value: unknown): KanbanManualCard[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((entry) => {
    const card = decodeManualCard(entry);
    return card === null ? [] : [card];
  });
}

function decodeCoordinator(value: unknown): KanbanCoordinatorRef | null {
  if (typeof value !== "object" || value === null) return null;
  const { environmentId, threadId, draftId } = value as Record<string, unknown>;
  if (typeof environmentId !== "string" || typeof threadId !== "string") return null;
  return { environmentId, threadId, draftId: typeof draftId === "string" ? draftId : null };
}

export interface KanbanProjectRef {
  readonly environmentId: string;
  readonly projectId: string;
}

export interface KanbanForkUpdate {
  readonly branch: string;
  readonly worktreePath: string;
  readonly backupPath: string;
}

function decodeStrings<K extends string>(
  value: unknown,
  keys: ReadonlyArray<K>,
): Record<K, string> | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const result = {} as Record<K, string>;
  for (const key of keys) {
    const field = record[key];
    if (typeof field !== "string") return null;
    result[key] = field;
  }
  return result;
}

function decodeCardSteps(value: unknown): Record<string, KanbanStep> {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, KanbanStep] => isKanbanStep(entry[1]),
    ),
  );
}

export type KanbanActivityKind = "feedback" | "done" | "needs-you" | "failed" | "moved" | "merged";

export interface KanbanActivityEntry {
  readonly id: string;
  readonly at: string;
  readonly kind: KanbanActivityKind;
  /** The thread, card or request the entry is about. */
  readonly title: string;
  readonly text: string;
  readonly threadKey?: string;
  readonly url?: string;
  /** For feedback on the user's own request, so the entry can open a thread to handle it. */
  readonly request?: KanbanRequestRef;
}

const MAX_ACTIVITY = 200;
const ACTIVITY_KINDS: ReadonlyArray<string> = [
  "feedback",
  "done",
  "needs-you",
  "failed",
  "moved",
  "merged",
];

function decodeActivity(value: unknown): KanbanActivityEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw: unknown) => {
    if (typeof raw !== "object" || raw === null) return [];
    const { id, at, kind, title, text, threadKey, url, request } = raw as Record<string, unknown>;
    const decodedRequest = decodeRequestRef(request);
    if (
      typeof id !== "string" ||
      typeof at !== "string" ||
      typeof kind !== "string" ||
      !ACTIVITY_KINDS.includes(kind) ||
      typeof title !== "string" ||
      typeof text !== "string"
    ) {
      return [];
    }
    return [
      {
        id,
        at,
        kind: kind as KanbanActivityKind,
        title,
        text,
        ...(typeof threadKey === "string" ? { threadKey } : {}),
        ...(typeof url === "string" ? { url } : {}),
        ...(decodedRequest === null ? {} : { request: decodedRequest }),
      },
    ];
  });
}

export interface KanbanMergeRequestFeedback {
  readonly at: string;
  readonly text: string;
  readonly request?: KanbanRequestRef;
}

/** Enough of one of the user's merge requests to load its discussions and open its branch. */
export interface KanbanRequestRef {
  readonly environmentId: string;
  readonly projectId: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly headBranch: string;
  readonly title: string;
  readonly url: string;
}

function decodeRequestRef(value: unknown): KanbanRequestRef | null {
  const strings = decodeStrings(value, [
    "environmentId",
    "projectId",
    "host",
    "repository",
    "headBranch",
    "title",
    "url",
  ]);
  const number = (value as { number?: unknown } | null)?.number;
  return strings === null || typeof number !== "number" ? null : { ...strings, number };
}

function decodeFeedback(value: unknown): Record<string, KanbanMergeRequestFeedback> {
  if (typeof value !== "object" || value === null) return {};
  const result: Record<string, KanbanMergeRequestFeedback> = {};
  for (const [url, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const { at, text, request } = raw as Record<string, unknown>;
    const decoded = decodeRequestRef(request);
    if (typeof at === "string" && typeof text === "string") {
      result[url] = { at, text, ...(decoded === null ? {} : { request: decoded }) };
    }
  }
  return result;
}

function decodeAuthoredSnapshots(value: unknown): Record<string, AuthoredMergeRequestSnapshot> {
  if (typeof value !== "object" || value === null) return {};
  const result: Record<string, AuthoredMergeRequestSnapshot> = {};
  const text = (raw: unknown) => (typeof raw === "string" ? raw : null);
  for (const [url, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const record = raw as Record<string, unknown>;
    const updatedAt = text(record.updatedAt);
    const commentsSeenAt = text(record.commentsSeenAt);
    if (updatedAt === null || commentsSeenAt === null) continue;
    result[url] = {
      updatedAt,
      commentsSeenAt,
      reviewDecision: text(record.reviewDecision),
      checksState: text(record.checksState),
    };
  }
  return result;
}

export interface KanbanMergeRequestSummary {
  readonly updatedAt: string;
  readonly text: string;
}

const MAX_MERGE_REQUEST_SUMMARIES = 60;

function decodeMergeRequestSummaries(value: unknown): Record<string, KanbanMergeRequestSummary> {
  if (typeof value !== "object" || value === null) return {};
  const result: Record<string, KanbanMergeRequestSummary> = {};
  for (const [url, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const { updatedAt, text } = raw as Record<string, unknown>;
    if (typeof updatedAt === "string" && typeof text === "string")
      result[url] = { updatedAt, text };
  }
  return result;
}

function decodeTemplate(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function decodeReviewLabels(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((label): label is string => typeof label === "string")
    : [];
}

function decodeSettledWorktrees(value: unknown): Record<string, true> {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(([path, settled]) =>
      settled === true ? [[path, true as const]] : [],
    ),
  );
}

function decodeBaseBranches(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(([key, branch]) =>
      typeof branch === "string" && branch.trim().length > 0 ? [[key, branch.trim()]] : [],
    ),
  );
}

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);

function decodeAssistantModel(value: unknown): ModelSelection | null {
  return value === null || value === undefined
    ? null
    : Option.getOrNull(decodeModelSelection(value));
}

function decodeAssistantThreads(value: unknown): Record<string, KanbanAssistantThread> {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(([slot, raw]) => {
      if (typeof raw !== "object" || raw === null) return [];
      const { environmentId, threadId, handledReplyId } = raw as Record<string, unknown>;
      if (typeof environmentId !== "string" || typeof threadId !== "string") return [];
      return [
        [
          slot,
          {
            environmentId,
            threadId,
            handledReplyId: typeof handledReplyId === "string" ? handledReplyId : null,
          },
        ],
      ];
    }),
  );
}

export function decodeKanbanBoardState(value: unknown): KanbanBoardState | null {
  if (typeof value !== "object" || value === null) return null;
  const { cards, overrides } = value as Record<string, unknown>;
  const decoded = decodeManualCards(cards);
  return decoded === null ? null : { cards: decoded, overrides: decodeOverrides(overrides) };
}

function decodeOverrides(value: unknown): Record<string, KanbanCardOverride> {
  if (typeof value !== "object" || value === null) return {};
  const result: Record<string, KanbanCardOverride> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const { column, placedAt, archivedAt, archivedTitle } = raw as Record<string, unknown>;
    const override: KanbanCardOverride = {
      ...(isKanbanColumnId(column) ? { column } : {}),
      ...(isKanbanColumnId(column) && typeof placedAt === "string" ? { placedAt } : {}),
      ...(typeof archivedAt === "string" ? { archivedAt } : {}),
      ...(typeof archivedAt === "string" && typeof archivedTitle === "string"
        ? { archivedTitle }
        : {}),
    };
    if (override.column !== undefined || override.archivedAt !== undefined) result[key] = override;
  }
  return result;
}

const KANBAN_STORAGE_KEY = "noeharness:kanban:v1";

/**
 * The desktop app keeps the board as a file in its data folder, so a new Chromium profile or a
 * reinstall keeps it; the first read there falls back to what Local Storage held. The web keeps
 * Local Storage.
 */
function kanbanStorage(): StateStorage {
  const local = resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
  const files = typeof window !== "undefined" ? window.desktopBridge?.clientState : undefined;
  if (files === undefined) return local;
  let pendingWrite = Promise.resolve();
  return {
    getItem: (name) =>
      files
        .get(KANBAN_STORAGE_KEY)
        .then((value) => value ?? local.getItem(name))
        .catch(() => local.getItem(name)),
    setItem: (name, value) => {
      // One write at a time, so an older board never lands after a newer one.
      pendingWrite = pendingWrite
        .then(() => files.set(KANBAN_STORAGE_KEY, value))
        .catch(() => {
          local.setItem(name, value);
        });
    },
    removeItem: (name) => local.removeItem(name),
  };
}

export const useKanbanStore = create<KanbanStoreState>()(
  persist(
    (set) => ({
      cards: [],
      overrides: {},
      coordinator: null,
      baseBranchByProject: {},
      settledWorktrees: {},
      announcedMerges: {},
      reviewLabels: [],
      reviewPromptTemplate: null,
      reviewScreenshots: true,
      mergeRequestSummaries: {},
      authoredSnapshots: {},
      mergeRequestFeedback: {},
      activity: [],
      activitySeenAt: null,
      activityRecapSince: null,
      cardSteps: {},
      forkSource: null,
      forkUpdate: null,
      assistantModel: null,
      assistantThreads: {},
      setCoordinator: (coordinator) => set({ coordinator }),
      setAssistantModel: (assistantModel) => set({ assistantModel }),
      setReviewLabels: (reviewLabels) => set({ reviewLabels }),
      setReviewPromptTemplate: (template) =>
        set({ reviewPromptTemplate: decodeTemplate(template) }),
      setReviewScreenshots: (reviewScreenshots) => set({ reviewScreenshots }),
      setAuthoredSnapshots: (authoredSnapshots) => set({ authoredSnapshots }),
      setForkSource: (forkSource) => set({ forkSource }),
      setForkUpdate: (forkUpdate) => set({ forkUpdate }),
      setCardStep: (key, step) =>
        set((state) => {
          const { [key]: _previous, ...rest } = state.cardSteps;
          return { cardSteps: step === null ? rest : { ...rest, [key]: step } };
        }),
      recordActivity: (entry) =>
        set((state) => ({
          activity: [
            { ...entry, id: randomUUID(), at: new Date().toISOString() },
            ...state.activity,
          ].slice(0, MAX_ACTIVITY),
        })),
      markActivitySeen: () =>
        set((state) => ({
          activitySeenAt: new Date().toISOString(),
          activityRecapSince:
            state.activitySeenAt !== null &&
            new Date(state.activitySeenAt).toDateString() !== new Date().toDateString()
              ? state.activitySeenAt
              : state.activityRecapSince,
        })),
      clearActivity: () => set({ activity: [] }),
      addMergeRequestFeedback: (url, feedback) =>
        set((state) => {
          const previous = state.mergeRequestFeedback[url];
          const text =
            previous === undefined ? feedback.text : `${previous.text} · ${feedback.text}`;
          return {
            mergeRequestFeedback: {
              ...state.mergeRequestFeedback,
              [url]: {
                at: feedback.at,
                text,
                ...(feedback.request === undefined ? {} : { request: feedback.request }),
              },
            },
          };
        }),
      clearMergeRequestFeedback: (urls) =>
        set((state) => {
          if (!urls.some((url) => state.mergeRequestFeedback[url] !== undefined)) return state;
          return {
            mergeRequestFeedback: Object.fromEntries(
              Object.entries(state.mergeRequestFeedback).filter(([url]) => !urls.includes(url)),
            ),
          };
        }),
      saveMergeRequestSummary: (url, summary) =>
        set((state) => {
          const { [url]: _previous, ...rest } = state.mergeRequestSummaries;
          // Oldest first, so the cap drops the summaries read longest ago.
          const kept = Object.entries(rest).slice(-(MAX_MERGE_REQUEST_SUMMARIES - 1));
          return { mergeRequestSummaries: { ...Object.fromEntries(kept), [url]: summary } };
        }),
      announceMerges: (worktreePaths) =>
        set((state) => ({
          announcedMerges: {
            ...state.announcedMerges,
            ...Object.fromEntries(worktreePaths.map((path) => [path, true as const])),
          },
        })),
      settleWorktree: (worktreePath) =>
        set((state) => ({
          settledWorktrees: { ...state.settledWorktrees, [worktreePath]: true },
        })),
      setAssistantThread: (slot, thread) =>
        set((state) => {
          const { [slot]: _removed, ...rest } = state.assistantThreads;
          return { assistantThreads: thread === null ? rest : { ...rest, [slot]: thread } };
        }),
      markAssistantReplyHandled: (slot, replyId) =>
        set((state) => {
          const thread = state.assistantThreads[slot];
          return thread === undefined
            ? {}
            : {
                assistantThreads: {
                  ...state.assistantThreads,
                  [slot]: { ...thread, handledReplyId: replyId },
                },
              };
        }),
      restoreBoard: ({ cards, overrides }) => set({ cards, overrides }),
      setProjectBaseBranch: (projectKey, branch) =>
        set((state) => {
          const { [projectKey]: _removed, ...rest } = state.baseBranchByProject;
          return {
            baseBranchByProject: branch === null ? rest : { ...rest, [projectKey]: branch },
          };
        }),
      addCard: (content, column) => {
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        set((state) => ({
          cards: [...state.cards, { id, kind: null, ...content, createdAt, threadKey: null }],
          overrides:
            column === undefined || column === "backlog"
              ? state.overrides
              : withOverride(state.overrides, manualCardKey(id), () => ({
                  column,
                  placedAt: createdAt,
                })),
        }));
        return id;
      },
      adoptThreadCard: (threadKey, content) =>
        set((state) => {
          const id = randomUUID();
          const threadCard = `thread:${threadKey}` as const;
          const { [threadCard]: placement, ...overrides } = state.overrides;
          return {
            cards: [
              ...state.cards,
              { id, kind: null, ...content, createdAt: new Date().toISOString(), threadKey },
            ],
            overrides:
              placement === undefined
                ? overrides
                : { ...overrides, [manualCardKey(id)]: placement },
          };
        }),
      updateCard: (id, content) =>
        set((state) => ({
          cards: state.cards.map((card) => (card.id === id ? { ...card, ...content } : card)),
        })),
      linkThread: (id, threadKey) =>
        set((state) => ({
          // A reused empty draft keeps its thread id, so an earlier card may still point at it.
          cards: state.cards.map((card) =>
            card.id === id
              ? { ...card, threadKey }
              : card.threadKey === threadKey
                ? { ...card, threadKey: null }
                : card,
          ),
          // The card now follows its thread, so a hand-placed column would hide that.
          overrides: withOverride(
            state.overrides,
            manualCardKey(id),
            ({ column: _c, placedAt: _p, ...rest }) => rest,
          ),
        })),
      deleteCard: (id) =>
        set((state) => ({
          cards: state.cards.filter((card) => card.id !== id),
          overrides: withOverride(state.overrides, manualCardKey(id), () => ({})),
        })),
      moveCard: (key, column) =>
        set((state) => ({
          overrides: withOverride(state.overrides, key, (current) => ({
            ...current,
            column,
            placedAt: new Date().toISOString(),
          })),
        })),
      resetColumn: (key) =>
        set((state) => ({
          overrides: withOverride(
            state.overrides,
            key,
            ({ column: _c, placedAt: _p, ...rest }) => rest,
          ),
        })),
      archiveCard: (key, title) =>
        set((state) => ({
          overrides: withOverride(state.overrides, key, (current) => ({
            ...current,
            archivedAt: new Date().toISOString(),
            ...(title === undefined ? {} : { archivedTitle: title }),
          })),
        })),
      unarchiveCard: (key) =>
        set((state) => ({
          overrides: withOverride(
            state.overrides,
            key,
            ({ archivedAt: _a, archivedTitle: _t, ...rest }) => rest,
          ),
        })),
    }),
    {
      name: "noeharness:kanban:v1",
      storage: createJSONStorage(kanbanStorage),
      version: 1,
      migrate: (persisted) => {
        const value = (persisted ?? {}) as Record<string, unknown>;
        return {
          cards: decodeManualCards(value.cards) ?? [],
          overrides: decodeOverrides(value.overrides),
          coordinator: decodeCoordinator(value.coordinator),
          baseBranchByProject: decodeBaseBranches(value.baseBranchByProject),
          settledWorktrees: decodeSettledWorktrees(value.settledWorktrees),
          announcedMerges: decodeSettledWorktrees(value.announcedMerges),
          reviewLabels: decodeReviewLabels(value.reviewLabels),
          reviewPromptTemplate: decodeTemplate(value.reviewPromptTemplate),
          reviewScreenshots: value.reviewScreenshots !== false,
          mergeRequestSummaries: decodeMergeRequestSummaries(value.mergeRequestSummaries),
          authoredSnapshots: decodeAuthoredSnapshots(value.authoredSnapshots),
          mergeRequestFeedback: decodeFeedback(value.mergeRequestFeedback),
          activity: decodeActivity(value.activity),
          activitySeenAt: typeof value.activitySeenAt === "string" ? value.activitySeenAt : null,
          activityRecapSince:
            typeof value.activityRecapSince === "string" ? value.activityRecapSince : null,
          cardSteps: decodeCardSteps(value.cardSteps),
          forkSource: decodeStrings(value.forkSource, ["environmentId", "projectId"]),
          forkUpdate: decodeStrings(value.forkUpdate, ["branch", "worktreePath", "backupPath"]),
          assistantModel: decodeAssistantModel(value.assistantModel),
          assistantThreads: decodeAssistantThreads(value.assistantThreads),
        };
      },
      merge: (persisted, current) => {
        const value = (persisted ?? {}) as Record<string, unknown>;
        return {
          ...current,
          cards: decodeManualCards(value.cards) ?? current.cards,
          overrides: decodeOverrides(value.overrides),
          coordinator: decodeCoordinator(value.coordinator),
          baseBranchByProject: decodeBaseBranches(value.baseBranchByProject),
          settledWorktrees: decodeSettledWorktrees(value.settledWorktrees),
          announcedMerges: decodeSettledWorktrees(value.announcedMerges),
          reviewLabels: decodeReviewLabels(value.reviewLabels),
          reviewPromptTemplate: decodeTemplate(value.reviewPromptTemplate),
          reviewScreenshots: value.reviewScreenshots !== false,
          mergeRequestSummaries: decodeMergeRequestSummaries(value.mergeRequestSummaries),
          authoredSnapshots: decodeAuthoredSnapshots(value.authoredSnapshots),
          mergeRequestFeedback: decodeFeedback(value.mergeRequestFeedback),
          activity: decodeActivity(value.activity),
          activitySeenAt: typeof value.activitySeenAt === "string" ? value.activitySeenAt : null,
          activityRecapSince:
            typeof value.activityRecapSince === "string" ? value.activityRecapSince : null,
          cardSteps: decodeCardSteps(value.cardSteps),
          forkSource: decodeStrings(value.forkSource, ["environmentId", "projectId"]),
          forkUpdate: decodeStrings(value.forkUpdate, ["branch", "worktreePath", "backupPath"]),
          assistantModel: decodeAssistantModel(value.assistantModel),
          assistantThreads: decodeAssistantThreads(value.assistantThreads),
        };
      },
      partialize: ({
        cards,
        overrides,
        coordinator,
        baseBranchByProject,
        settledWorktrees,
        announcedMerges,
        reviewLabels,
        reviewPromptTemplate,
        reviewScreenshots,
        mergeRequestSummaries,
        authoredSnapshots,
        mergeRequestFeedback,
        activity,
        activitySeenAt,
        activityRecapSince,
        cardSteps,
        forkSource,
        forkUpdate,
        assistantModel,
        assistantThreads,
      }) => ({
        cards,
        overrides,
        coordinator,
        baseBranchByProject,
        settledWorktrees,
        announcedMerges,
        reviewLabels,
        reviewPromptTemplate,
        reviewScreenshots,
        mergeRequestSummaries,
        authoredSnapshots,
        mergeRequestFeedback,
        activity,
        activitySeenAt,
        activityRecapSince,
        cardSteps,
        forkSource,
        forkUpdate,
        assistantModel,
        assistantThreads,
      }),
    },
  ),
);

/** The card a thread was started from, if any. */
export function useKanbanCardForThread(threadKey: string | null): KanbanManualCard | null {
  return useKanbanStore((state) =>
    threadKey === null ? null : (state.cards.find((card) => card.threadKey === threadKey) ?? null),
  );
}

/** The title of the card a thread was started from, read when its draft is sent. */
export function kanbanCardTitleForThread(threadKey: string): string | null {
  return (
    useKanbanStore.getState().cards.find((card) => card.threadKey === threadKey)?.title ?? null
  );
}

/** The board AI's own threads answer in the board, so they raise no notification. */
export function isKanbanAssistantThread(environmentId: string, threadId: string): boolean {
  return Object.values(useKanbanStore.getState().assistantThreads).some(
    (thread) => thread.environmentId === environmentId && thread.threadId === threadId,
  );
}
