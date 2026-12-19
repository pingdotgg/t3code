import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type ProviderApprovalDecision,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";
import { nextId, nextThreadId } from "../lib/clientIds.ts";
import {
  type QuestionAnswers,
  DEV_REPLAY_PROVIDER,
  ServerSummary,
  ShellState,
  ThreadDetail,
  TimelineItem,
  type ProjectFileEntry,
  type ProviderModelOption,
  type UploadedAttachment,
  type VcsRefItem,
} from "../model.ts";
import { T3Server } from "./T3Server.ts";

// Fixtures are written as the wire carries them; decoding brands their ids.
const decode = Schema.decodeSync;

/** The primary environment of the memory layers. */
export const memoryEnvironmentId = decode(EnvironmentId)("local");

/** Seeds for `makeT3ServerMemoryLayer` when a test passes none. */
export const memoryShell: ShellState = decode(ShellState)({
  projects: [
    {
      id: "proj-1",
      environmentId: memoryEnvironmentId,
      title: "codething-mvp",
      workspaceRoot: "/workspace/codething-mvp",
      defaultProvider: "devReplay",
      defaultModel: "showcase",
    },
  ],
  threads: [
    {
      id: "thread-1",
      environmentId: memoryEnvironmentId,
      projectId: "proj-1",
      title: "Try Effect UI",
      status: "idle",
      provider: "devReplay",
      model: "showcase",
      interactionMode: "default",
      runtimeMode: "full-access",
      branch: "main",
      updatedAt: "2026-11-25T22:00:00.000Z",
      latestMessagePreview: "Ready to build with Effect UI.",
      hasPendingApproval: false,
      lastError: null,
    },
  ],
});

export const memoryModels: ReadonlyArray<ProviderModelOption> = [
  {
    provider: DEV_REPLAY_PROVIDER,
    providerLabel: "Replay (dev)",
    model: "showcase",
    modelLabel: "Showcase",
  },
];

export const memorySummary = (models: ReadonlyArray<ProviderModelOption>): ServerSummary =>
  decode(ServerSummary)({
    cwd: "/workspace/codething-mvp",
    environmentId: "env-memory",
    providers: [
      {
        instanceId: "devReplay",
        driver: "devReplay",
        displayName: "Replay (dev)",
        enabled: true,
        status: "ready",
        modelCount: models.length,
      },
    ],
  });

export const memoryThreads: Readonly<Record<string, ThreadDetail>> = {
  "thread-1": decode(ThreadDetail)({
    threadId: "thread-1",
    title: "Try Effect UI",
    status: "idle",
    provider: "devReplay",
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: "main",
    items: [
      {
        _tag: "UserMessage",
        id: "m-1",
        text: "How does Effect UI feel?",
        createdAt: "2026-11-25T22:00:00.000Z",
      },
      {
        _tag: "AssistantMessage",
        id: "m-2",
        text: "Every component is its own **Elm Architecture** program backed by Effect Layers.",
        streaming: false,
        createdAt: "2026-11-25T22:00:01.000Z",
      },
    ],
  }),
};

export function makeMemory(initial?: {
  /** The environment the memory server stands in for; new rows name it. */
  readonly environmentId?: EnvironmentId;
  readonly authenticated?: boolean;
  /** An authenticated check reports that a URL pairing token paired this browser. */
  readonly pairedFromUrl?: boolean;
  readonly shell?: ShellState;
  readonly models?: ReadonlyArray<ProviderModelOption>;
  readonly summary?: ServerSummary;
  readonly threads?: Readonly<Record<string, ThreadDetail>>;
}) {
  return Layer.effect(
    T3Server,
    Effect.gen(function* () {
      const environmentId = initial?.environmentId ?? memoryEnvironmentId;
      const authRef = yield* Ref.make(initial?.authenticated ?? true);
      const shellRef = yield* SubscriptionRef.make<ShellState>(initial?.shell ?? memoryShell);
      const models = initial?.models ?? memoryModels;
      const summary = initial?.summary ?? memorySummary(models);
      const detailsRef = yield* SubscriptionRef.make<Readonly<Record<string, ThreadDetail>>>(
        initial?.threads ?? memoryThreads,
      );

      return {
        checkAuth: Ref.get(authRef).pipe(
          Effect.map((ok) =>
            ok
              ? ({ _tag: "Authenticated", pairedFromUrl: initial?.pairedFromUrl ?? false } as const)
              : ({ _tag: "NeedsPairing", reason: msg("Pairing required") } as const),
          ),
        ),
        shellStream: SubscriptionRef.changes(shellRef),
        trackThreadVisit: () => Stream.empty,
        configStream: Stream.succeed({ models, summary }),
        threadStream: (threadId) =>
          SubscriptionRef.changes(detailsRef).pipe(
            Stream.filterMap((map) => {
              const detail = map[threadId];
              return detail ? Result.succeed(detail) : Result.failVoid;
            }),
          ),
        createThread: Effect.fn("T3ServerMemory.createThread")(function* (input: {
          readonly projectId: ProjectId;
          readonly title: string;
          readonly provider: ProviderInstanceId;
          readonly model: string;
          readonly interactionMode?: "default" | "plan" | undefined;
          readonly runtimeMode?: RuntimeMode | undefined;
        }) {
          const millis = yield* Clock.currentTimeMillis;
          const now = DateTime.formatIso(yield* DateTime.now);
          // Mints the memory server's id for the new thread.
          const id = ThreadId.make(`thread-${millis}`);
          const interactionMode = input.interactionMode ?? "default";
          const runtimeMode = input.runtimeMode ?? "full-access";
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: [
              {
                id,
                environmentId,
                projectId: input.projectId,
                title: input.title,
                status: "idle",
                provider: input.provider,
                model: input.model,
                interactionMode,
                runtimeMode,
                branch: "main",
                updatedAt: now,
                latestMessagePreview: null,
                hasPendingApproval: false,
                lastError: null,
              },
              ...shell.threads,
            ],
          }));
          yield* SubscriptionRef.update(detailsRef, (map) => ({
            ...map,
            [id]: {
              threadId: id,
              title: input.title,
              status: "idle",
              provider: input.provider,
              model: input.model,
              interactionMode,
              runtimeMode,
              branch: "main",
              items: [],
            },
          }));
          return id;
        }),
        sendMessage: Effect.fn("T3ServerMemory.sendMessage")(function* (input: {
          readonly threadId: ThreadId;
          readonly text: string;
          readonly provider: ProviderInstanceId;
          readonly model: string;
          readonly attachments?: ReadonlyArray<UploadedAttachment> | undefined;
        }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const attachmentSuffix =
            input.attachments && input.attachments.length > 0
              ? ` [${input.attachments.map((a) => a.name).join(", ")}]`
              : "";
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                items: [
                  ...existing.items,
                  TimelineItem.UserMessage({
                    id: TurnItemId.make(`u-${existing.items.length + 1}`),
                    text: `${input.text}${attachmentSuffix}`,
                    createdAt: now,
                  }),
                  TimelineItem.AssistantMessage({
                    id: TurnItemId.make(`a-${existing.items.length + 2}`),
                    text: `Echo from Effect UI memory server: ${input.text}${attachmentSuffix}`,
                    streaming: false,
                    createdAt: now,
                  }),
                ],
              },
            };
          });
        }),
        uploadAttachment: Effect.fn("T3ServerMemory.uploadAttachment")(function* (input) {
          const id = yield* nextId("att");
          return {
            type: input.mimeType.startsWith("image/") ? "image" : "file",
            id,
            name: input.name,
            mimeType: input.mimeType || "application/octet-stream",
            sizeBytes: input.bytes.byteLength,
          } satisfies UploadedAttachment;
        }),
        stopThread: Effect.fn("T3ServerMemory.stopThread")(function* () {}),
        settleThread: Effect.fn("T3ServerMemory.settleThread")(function* (threadId: ThreadId) {
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === threadId ? { ...t, settled: true, settledAt: now, snoozedUntil: null } : t,
            ),
          }));
        }),
        unsettleThread: Effect.fn("T3ServerMemory.unsettleThread")(function* (threadId: ThreadId) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === threadId ? { ...t, settled: false, settledAt: null } : t,
            ),
          }));
        }),
        archiveThread: Effect.fn("T3ServerMemory.archiveThread")(function* (threadId: ThreadId) {
          yield* SubscriptionRef.update(shellRef, (shell) => {
            const target = shell.threads.find((t) => t.id === threadId);
            return {
              ...shell,
              threads: shell.threads.filter((t) => t.id !== threadId),
              archivedThreads: target
                ? [target, ...(shell.archivedThreads ?? []).filter((t) => t.id !== threadId)]
                : (shell.archivedThreads ?? []),
            };
          });
        }),
        setThreadBranch: Effect.fn("T3ServerMemory.setThreadBranch")(function* () {}),
        renameThread: Effect.fn("T3ServerMemory.renameThread")(function* (input: {
          readonly threadId: ThreadId;
          readonly title: string;
        }) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === input.threadId ? { ...t, title: input.title } : t,
            ),
          }));
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return { ...map, [input.threadId]: { ...existing, title: input.title } };
          });
        }),
        setModelSelection: Effect.fn("T3ServerMemory.setModelSelection")(function* (input: {
          readonly threadId: ThreadId;
          readonly provider: ProviderInstanceId;
          readonly model: string;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                provider: input.provider,
                model: input.model,
              },
            };
          });
        }),
        setInteractionMode: Effect.fn("T3ServerMemory.setInteractionMode")(function* (input: {
          readonly threadId: ThreadId;
          readonly interactionMode: "default" | "plan";
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                interactionMode: input.interactionMode,
              },
            };
          });
        }),
        setRuntimeMode: Effect.fn("T3ServerMemory.setRuntimeMode")(function* (input: {
          readonly threadId: ThreadId;
          readonly runtimeMode: RuntimeMode;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                runtimeMode: input.runtimeMode,
              },
            };
          });
        }),
        respondApproval: Effect.fn("T3ServerMemory.respondApproval")(function* (input: {
          readonly threadId: ThreadId;
          readonly requestId: RuntimeRequestId;
          readonly decision: ProviderApprovalDecision;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                items: existing.items.map((item) =>
                  item._tag === "ApprovalRequest" && item.requestId === input.requestId
                    ? TimelineItem.ApprovalRequest({ ...item, status: input.decision })
                    : item,
                ),
              },
            };
          });
        }),
        respondUserInput: Effect.fn("T3ServerMemory.respondUserInput")(function* (input: {
          readonly threadId: ThreadId;
          readonly requestId: RuntimeRequestId;
          readonly answers: QuestionAnswers;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                items: existing.items.map((item) =>
                  item._tag === "UserInputRequest" && item.requestId === input.requestId
                    ? TimelineItem.UserInputRequest({ ...item, status: "completed" })
                    : item,
                ),
              },
            };
          });
        }),
        dismissUserInput: Effect.fn("T3ServerMemory.dismissUserInput")(function* (input: {
          readonly threadId: ThreadId;
          readonly requestId: RuntimeRequestId;
        }) {
          yield* SubscriptionRef.update(detailsRef, (map) => {
            const existing = map[input.threadId];
            if (!existing) return map;
            return {
              ...map,
              [input.threadId]: {
                ...existing,
                items: existing.items.map((item) =>
                  item._tag === "UserInputRequest" && item.requestId === input.requestId
                    ? TimelineItem.UserInputRequest({ ...item, status: "dismissed" })
                    : item,
                ),
              },
            };
          });
        }),
        listVcsRefs: Effect.fn("T3ServerMemory.listVcsRefs")(() =>
          Effect.succeed([
            { name: "main", current: true, isRemote: false },
            { name: "feat/effect-ui", current: false, isRemote: false },
          ] satisfies ReadonlyArray<VcsRefItem>),
        ),
        switchVcsRef: Effect.fn("T3ServerMemory.switchVcsRef")(() => Effect.void),
        createVcsRef: Effect.fn("T3ServerMemory.createVcsRef")(() => Effect.void),
        terminalWrite: Effect.fn("T3ServerMemory.terminalWrite")(function* () {}),
        searchProjectEntries: Effect.fn("T3ServerMemory.searchProjectEntries")(({ query }) => {
          const all: ReadonlyArray<ProjectFileEntry> = [
            { path: "apps/web-effect/src/components/App.ts", kind: "file" },
            { path: "apps/web-effect/src/components/ThreadView.ts", kind: "file" },
            { path: "apps/web-effect/src/services/T3Server.ts", kind: "file" },
          ];
          const q = query.trim().toLowerCase();
          return Effect.succeed(
            q.length === 0 ? all : all.filter((e) => e.path.toLowerCase().includes(q)),
          );
        }),
        createNewProject: Effect.fn("T3ServerMemory.createNewProject")(function* (name) {
          const id = ProjectId.make(`proj-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`);
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            projects: [
              ...shell.projects,
              {
                id,
                environmentId,
                title: name,
                workspaceRoot: `/workspace/${name}`,
                defaultProvider: DEV_REPLAY_PROVIDER,
                defaultModel: "showcase",
              },
            ],
          }));
          return id;
        }),
        unarchiveThread: Effect.fn("T3ServerMemory.unarchiveThread")(function* (
          threadId: ThreadId,
        ) {
          yield* SubscriptionRef.update(shellRef, (shell) => {
            const archived = shell.archivedThreads ?? [];
            const found = archived.find((t) => t.id === threadId);
            if (!found) return shell;
            return {
              ...shell,
              threads: [found, ...shell.threads],
              archivedThreads: archived.filter((t) => t.id !== threadId),
            };
          });
        }),
        setPinnedThread: Effect.fn("T3ServerMemory.setPinnedThread")(function* (input: {
          readonly threadId: ThreadId;
          readonly pinned: boolean;
        }) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === input.threadId ? { ...t, pinned: input.pinned } : t,
            ),
          }));
        }),
        snoozeThread: Effect.fn("T3ServerMemory.snoozeThread")(function* (input: {
          readonly threadId: ThreadId;
          readonly durationHours?: number;
        }) {
          const baseMs = Math.max(DateTime.toEpochMillis(yield* DateTime.now), 1_800_000_000_000);
          const snoozedUntil = DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(baseMs), { hours: input.durationHours ?? 4 }),
          );
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === input.threadId ? { ...t, snoozedUntil } : t,
            ),
          }));
        }),
        unsnoozeThread: Effect.fn("T3ServerMemory.unsnoozeThread")(function* (threadId: ThreadId) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === threadId ? { ...t, snoozedUntil: null } : t,
            ),
          }));
        }),
        markThreadUnread: Effect.fn("T3ServerMemory.markThreadUnread")(function* (
          threadId: ThreadId,
        ) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.map((t) =>
              t.id === threadId ? { ...t, lastVisitedAt: "1970-01-01T00:00:00.000Z" } : t,
            ),
          }));
        }),
        forkThread: Effect.fn("T3ServerMemory.forkThread")(function* (sourceThreadId: ThreadId) {
          const targetId = yield* nextThreadId;
          const shell = yield* SubscriptionRef.get(shellRef);
          const source = shell.threads.find((t) => t.id === sourceThreadId);
          if (source) {
            const forked = {
              ...source,
              id: targetId,
              title: `${source.title} (fork)`,
            };
            yield* SubscriptionRef.update(shellRef, (s) => ({
              ...s,
              threads: [forked, ...s.threads],
            }));
            yield* SubscriptionRef.update(detailsRef, (map) => {
              const existing = map[sourceThreadId];
              return existing
                ? { ...map, [targetId]: { ...existing, threadId: targetId, title: forked.title } }
                : map;
            });
          }
          return targetId;
        }),
        deleteThread: Effect.fn("T3ServerMemory.deleteThread")(function* (threadId: ThreadId) {
          yield* SubscriptionRef.update(shellRef, (shell) => ({
            ...shell,
            threads: shell.threads.filter((t) => t.id !== threadId),
            archivedThreads: (shell.archivedThreads ?? []).filter((t) => t.id !== threadId),
          }));
        }),
        openInEditor: Effect.fn("T3ServerMemory.openInEditor")(function* () {}),
      };
    }),
  );
}
