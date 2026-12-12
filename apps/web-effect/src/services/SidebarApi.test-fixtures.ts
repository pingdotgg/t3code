import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { DEV_REPLAY_PROVIDER } from "../model.ts";
import * as T3Server from "./T3Server.ts";
import {
  DEFAULT_ENVIRONMENT_INFO,
  type OlderSettledPage,
  type FileMatch,
  type ContentSearchResult,
  type ThreadSearchResults,
  SidebarRequestError,
  SidebarApi,
} from "./SidebarApi.ts";

const memoryNoop = Effect.fn("SidebarApiMemory.noop")(function* (_input: unknown) {});

/** Memory mode keeps no server state for these operations. */
/** Tests: the memory sidebar service, reporting each project update to `onUpdateProject`. */
export const makeMemory = (
  onUpdateProject: (input: Parameters<SidebarApi["Service"]["updateProject"]>[0]) => void,
) =>
  Layer.effect(
    SidebarApi,
    Effect.map(Effect.service(SidebarApi), (memory) =>
      SidebarApi.of({
        ...memory,
        updateProject: Effect.fn("SidebarApiMemory.updateProject")(function* (input) {
          yield* Effect.sync(() => onUpdateProject(input));
        }),
      }),
    ),
  ).pipe(Layer.provide(layerMemory));

export const layerMemory = Layer.succeed(SidebarApi, {
  reorderPinnedThread: memoryNoop,
  reorderActiveThread: memoryNoop,
  // The undo's ordering lives on the server; memory mode un-settles through the memory T3Server.
  restoreUnsettledThread: Effect.fn("SidebarApiMemory.restoreUnsettledThread")(function* ({
    threadId,
  }: {
    readonly threadId: ThreadId;
  }) {
    const server = yield* Effect.serviceOption(T3Server.T3Server);
    if (Option.isNone(server)) return;
    yield* server.value
      .unsettleThread(threadId)
      .pipe(
        Effect.mapError((cause) => new SidebarRequestError({ operation: "unsettleThread", cause })),
      );
  }),
  pinThreadAt: memoryNoop,
  setThreadAutoSettle: memoryNoop,
  setThreadGroup: memoryNoop,
  regenerateThreadTitle: memoryNoop,
  visitThread: memoryNoop,
  addProject: Effect.fn("SidebarApiMemory.addProject")(function* ({ title }) {
    yield* Effect.void;
    // The memory server mints the new project's id.
    return ProjectId.make(`project-${title}`);
  }),
  cloneProject: Effect.fn("SidebarApiMemory.cloneProject")(function* (input: { title: string }) {
    yield* Effect.void;
    return ProjectId.make(`project-${input.title}`);
  }),
  updateProject: memoryNoop,
  searchThreadMessages: Effect.fn("SidebarApiMemory.searchThreadMessages")(function* (
    _query: string,
  ) {
    yield* Effect.void;
    return { matches: [], threads: [] } satisfies ThreadSearchResults;
  }),
  // The memory machine has no source control host to ask.
  pullRequestSummary: Effect.fn("SidebarApiMemory.pullRequestSummary")(function* () {
    return yield* new SidebarRequestError({ operation: "pullRequestSummary", cause: "no host" });
  }),
  copyText: memoryNoop,
  copyWithContext: memoryNoop,
  environmentInfo: Stream.make({
    ...DEFAULT_ENVIRONMENT_INFO,
    guestSharing: true,
    providers: [
      {
        instanceId: DEV_REPLAY_PROVIDER,
        driver: "acpRegistry",
        models: [{ slug: "showcase", name: "Showcase" }],
      },
    ],
  }),
  createGuestShare: Effect.fn("SidebarApiMemory.createGuestShare")(function* (threadId: ThreadId) {
    yield* Effect.void;
    return {
      url: `https://guest.example/share/${threadId}`,
      expiresAt: "2030-01-01T00:00:00.000Z",
      guestName: null,
    };
  }),
  closeGuestShare: memoryNoop,
  turnThreadIntoProject: Effect.fn("SidebarApiMemory.turnThreadIntoProject")(function* (
    threadId: ThreadId,
  ) {
    yield* Effect.void;
    // The memory server mints the new project's id.
    return ProjectId.make(`project-${threadId}`);
  }),
  moveThreadWorkspace: memoryNoop,
  // Memory mode has no folders on disk.
  isDirectory: Effect.fn("SidebarApiMemory.isDirectory")(function* (_path: string) {
    yield* Effect.void;
    return false;
  }),
  loadOlderSettled: Effect.fn("SidebarApiMemory.loadOlderSettled")(function* (_input: unknown) {
    yield* Effect.void;
    const page: OlderSettledPage = { threads: [], remaining: 0 };
    return page;
  }),
  searchFiles: Effect.fn("SidebarApiMemory.searchFiles")(function* (_input: unknown) {
    yield* Effect.void;
    return [] as ReadonlyArray<FileMatch>;
  }),
  searchContents: Effect.fn("SidebarApiMemory.searchContents")(function* (_input: unknown) {
    yield* Effect.void;
    const result: ContentSearchResult = { matches: [], truncated: false, invalidRegex: false };
    return result;
  }),
  // Memory threads have no worktrees on disk.
  orphanedWorktree: Effect.fn("SidebarApiMemory.orphanedWorktree")(function* (_threadId: ThreadId) {
    yield* Effect.void;
    return null;
  }),
  worktreeStillOrphaned: Effect.fn("SidebarApiMemory.worktreeStillOrphaned")(function* (_input: {
    readonly threadId: ThreadId;
  }) {
    yield* Effect.void;
    return true;
  }),
  stopSessionBeforeDelete: memoryNoop,
  removeWorktree: memoryNoop,
  refreshVcsStatus: memoryNoop,
});
