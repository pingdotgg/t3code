import {
  EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t2code/contracts/baseSchemas";
import type {
  SpaceFormLink,
  SpaceFormLinkId,
  SpaceFormLinkTarget,
} from "@t2code/contracts/spaceFormLink";
import type {
  SpacePageShare,
  SpacePageShareId,
  SpaceSharedPage,
} from "@t2code/contracts/spacePageShare";
import type {
  SpaceSharedDatabase,
  SpaceSharedDatabaseRowPage,
} from "@t2code/contracts/spacePageShareDatabase";
import type { SpaceSharedForm } from "@t2code/contracts/spacePageShareForm";
import type { SpacesStorageStatus } from "@t2code/contracts/settings";
import type { SpaceContextCaptureResult } from "@t2code/contracts/composerContext";
import * as C from "@t2code/contracts/spaces";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { openMediaFile } from "../assets/MediaFile.ts";
import * as Runtime from "./service/Runtime.ts";
import * as AssetOps from "./service/Assets.ts";
import * as AllPagesOps from "./service/AllPages.ts";
import * as TemplateOps from "./service/Templates.ts";
import * as BacklinkOps from "./service/Backlinks.ts";
import * as RevisionOps from "./service/Revisions.ts";
import * as RevisionDiffOps from "./service/RevisionDiff.ts";
import * as PageSessionOps from "./service/PageSessionOps.ts";
import * as AgentAskOps from "./service/AgentAsks.ts";
import * as RowAgentRunOps from "./service/RowAgentRuns.ts";
import * as ListOps from "./service/Lists.ts";
import * as DatabaseChangeOps from "./service/DatabaseChanges.ts";
import * as PageChangeOps from "./service/PageChanges.ts";
import * as DatabaseReadOps from "./service/DatabaseReads.ts";
import * as ReadOps from "./service/Reads.ts";
import * as SyncedOps from "./service/Synced.ts";
import * as CommentOps from "./service/Comments.ts";
import * as FormLinkOps from "./service/FormLinkOps.ts";
import * as ShareOps from "./service/Shares.ts";
import * as SharedDatabaseOps from "./service/SharedDatabases.ts";
import * as SharedFormOps from "./service/SharedForms.ts";
import type { Json } from "./databases/Json.ts";
import type { QueryOutcome, QueryParams } from "./sharedDatabases/Read.ts";
import * as MutationOps from "./service/Mutations.ts";
import * as MaintenanceOps from "./service/Maintenance.ts";

export interface ResolvedAssetFile {
  readonly path: string;
  readonly digest: string;
  readonly byteSize: number;
  readonly name: string;
  readonly mimeType: C.SpaceAssetMetadata["mimeType"];
  readonly file: NonNullable<Effect.Success<ReturnType<typeof openMediaFile>>>;
}

export class SpacesService extends Context.Service<
  SpacesService,
  {
    /** The open database, for server features that keep their own tables in it. */
    readonly database: Effect.Effect<SqlClient.SqlClient, C.SpacesUnavailableError>;
    /** Block edits the server makes itself, atomically and under the page's revision check. */
    readonly applyServerBlocks: (input: {
      readonly environmentId: EnvironmentId;
      readonly pageId: C.SpacePageId;
      readonly baseRevision: number;
      readonly batches: ReadonlyArray<ReadonlyArray<C.SpaceBlockMutation>>;
    }) => Effect.Effect<
      { readonly status: "saved"; readonly revision: number } | { readonly status: "conflict" },
      C.SpaceServiceError
    >;
    readonly reclaimExistingStorage: Effect.Effect<void, C.SpaceServiceError>;
    readonly maintainAssets: Effect.Effect<SpacesStorageStatus | null, C.SpaceServiceError>;
    readonly createAssetUpload: (
      input: unknown,
      callerId: string,
    ) => Effect.Effect<
      C.SpaceAssetUploadCreateResult,
      C.SpaceServiceError,
      ServerSecretStore.ServerSecretStore
    >;
    readonly getAssetUpload: (
      input: unknown,
      callerId: string,
    ) => Effect.Effect<C.SpaceAssetUploadStatus, C.SpaceServiceError>;
    readonly discardAssetUpload: (
      input: unknown,
      callerId: string,
    ) => Effect.Effect<void, C.SpaceServiceError>;
    readonly finalizeAssetUpload: (
      input: unknown,
      callerId: string,
    ) => Effect.Effect<C.SpaceAssetMetadata, C.SpaceServiceError>;
    readonly listAssets: (
      input: unknown,
    ) => Effect.Effect<C.SpaceAssetListResult, C.SpaceServiceError>;
    readonly getAssetMetadata: (
      input: unknown,
    ) => Effect.Effect<C.SpaceAssetMetadata, C.SpaceServiceError>;
    readonly resolveAssetFile: (
      input: unknown,
    ) => Effect.Effect<ResolvedAssetFile, C.SpaceServiceError, Scope.Scope>;
    readonly receiveAssetUpload: <E, R>(
      token: string,
      contentLength: string | undefined,
      body: Stream.Stream<Uint8Array, E, R>,
    ) => Effect.Effect<
      C.SpaceAssetMetadata,
      C.SpaceServiceError,
      R | ServerSecretStore.ServerSecretStore
    >;
    readonly getCapability: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<C.SpaceCapability | null, C.SpaceServiceError>;
    /** Fails like any call would when Spaces is off or the environment is not this server's. */
    readonly checkAvailable: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, C.SpaceServiceError>;
    // Inputs remain raw until the service's strict, size-bounded decoding boundary.
    readonly search: (input: unknown) => Effect.Effect<C.SpaceSearchResult, C.SpaceServiceError>;
    readonly listSpaces: (input: unknown) => Effect.Effect<C.SpaceListResult, C.SpaceServiceError>;
    readonly listPages: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageListResult, C.SpaceServiceError>;
    readonly addPin: (input: unknown) => Effect.Effect<{}, C.SpaceServiceError>;
    readonly removePin: (input: unknown) => Effect.Effect<{}, C.SpaceServiceError>;
    readonly recordRecent: (input: unknown) => Effect.Effect<{}, C.SpaceServiceError>;
    readonly listPins: (
      input: unknown,
    ) => Effect.Effect<C.SpaceAllPagesResult, C.SpaceServiceError>;
    readonly listRecents: (
      input: unknown,
    ) => Effect.Effect<C.SpaceAllPagesResult, C.SpaceServiceError>;
    readonly listAllPages: (
      input: unknown,
    ) => Effect.Effect<C.SpaceAllPagesResult, C.SpaceServiceError>;
    readonly getPage: (input: unknown) => Effect.Effect<C.SpacePageGetResult, C.SpaceServiceError>;
    readonly readBlocks: (
      input: unknown,
    ) => Effect.Effect<C.SpaceReadBlocksResult, C.SpaceServiceError>;
    readonly readSubtree: (
      input: unknown,
    ) => Effect.Effect<C.SpaceReadSubtreeResult, C.SpaceServiceError>;
    readonly unsyncBlocks: (
      input: unknown,
    ) => Effect.Effect<C.SpaceUnsyncResult, C.SpaceServiceError>;
    readonly appendBlocks: (
      input: unknown,
    ) => Effect.Effect<C.SpaceBlocksAppendResult, C.SpaceServiceError>;
    readonly listComments: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCommentsListResult, C.SpaceServiceError>;
    readonly createCommentThread: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCommentMutationResult, C.SpaceServiceError>;
    readonly replyComment: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCommentMutationResult, C.SpaceServiceError>;
    /** A reply authored by the agent thread that called the MCP tool. */
    readonly agentReplyComment: (
      input: C.SpaceCommentReplyInput,
      agentThreadId: ThreadId,
    ) => Effect.Effect<C.SpaceCommentMutationResult, C.SpaceServiceError>;
    readonly editComment: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCommentMutationResult, C.SpaceServiceError>;
    readonly deleteComment: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCommentMutationResult, C.SpaceServiceError>;
    readonly resolveCommentThread: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCommentMutationResult, C.SpaceServiceError>;
    readonly reopenCommentThread: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCommentMutationResult, C.SpaceServiceError>;
    /** The comment, its thread and page, for sending it to a session; refuses agent and resolved comments. */
    readonly prepareCommentDispatch: (input: {
      readonly environmentId: EnvironmentId;
      readonly commentId: C.SpaceCommentId;
    }) => Effect.Effect<
      {
        readonly comment: C.SpaceComment;
        readonly thread: C.SpaceCommentThread;
        readonly page: {
          readonly id: C.SpacePageId;
          readonly spaceId: C.SpaceId;
          readonly title: string;
        };
      },
      C.SpaceServiceError
    >;
    /** Stores the session a comment was sent to; the same target and message replays the stored row. */
    readonly recordCommentDispatch: (
      input: CommentOps.RecordDispatchInput,
    ) => Effect.Effect<
      { readonly dispatch: C.SpaceCommentDispatch; readonly commentRevision: number },
      C.SpaceServiceError
    >;
    /** Moves the dispatches of a run to a status; true when a row changed. */
    readonly updateCommentDispatchRun: (input: {
      readonly runId: RunId;
      readonly status: C.SpaceCommentDispatchStatus;
    }) => Effect.Effect<boolean, C.SpaceServiceError>;
    readonly listActiveCommentDispatches: () => Effect.Effect<
      ReadonlyArray<{
        readonly commentId: C.SpaceCommentId;
        readonly projectId: ProjectId;
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly status: C.SpaceCommentDispatchStatus;
      }>,
      C.SpaceServiceError
    >;
    readonly createSpace: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCreateResult, C.SpaceServiceError>;
    readonly renameSpace: (
      input: unknown,
    ) => Effect.Effect<C.SpaceRenameResult, C.SpaceServiceError>;
    readonly setDefaultSpace: (
      input: unknown,
    ) => Effect.Effect<C.SpaceSetDefaultResult, C.SpaceServiceError>;
    readonly createPage: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageCreateResult, C.SpaceServiceError>;
    readonly duplicatePage: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageDuplicateResult, C.SpaceServiceError>;
    readonly listPageRevisions: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageRevisionsResult, C.SpaceServiceError>;
    readonly listPageBacklinks: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageBacklinksResult, C.SpaceServiceError>;
    readonly diffPageRevisions: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageRevisionDiffResult, C.SpaceServiceError>;
    readonly restorePageRevision: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageRestoreRevisionResult, C.SpaceServiceError>;
    readonly listPageSessions: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageSessionsResult, C.SpaceServiceError>;
    /** Notes that a thread's message referenced pages; unknown pages are skipped. */
    readonly recordPageReferences: (
      input: PageSessionOps.RecordPageReferencesInput,
    ) => Effect.Effect<void, C.SpaceServiceError>;
    /** The live page (and block) an Ask agent request targets, and the session an earlier send of the same request used. */
    readonly prepareAgentAsk: (input: AgentAskOps.PrepareAgentAskInput) => Effect.Effect<
      {
        readonly page: {
          readonly id: C.SpacePageId;
          readonly spaceId: C.SpaceId;
          readonly title: string;
        };
        readonly resolvedBlockId: C.SpaceBlockId | undefined;
        readonly existing: AgentAskOps.AskSession | undefined;
      },
      C.SpaceServiceError
    >;
    /** Stores the session an Ask agent request went to; the same request replays the stored row. */
    readonly recordAgentAsk: (
      input: AgentAskOps.RecordAgentAskInput,
    ) => Effect.Effect<AgentAskOps.AskSession, C.SpaceServiceError>;
    readonly prepareRowAgentRun: (
      input: RowAgentRunOps.PrepareRowAgentRunInput,
    ) => Effect.Effect<RowAgentRunOps.PreparedRowAgentRun, C.SpaceServiceError>;
    readonly recordRowAgentRun: (
      input: RowAgentRunOps.RecordRowAgentRunInput,
    ) => Effect.Effect<AgentAskOps.AskSession, C.SpaceServiceError>;
    readonly listRowAgentRuns: (
      input: unknown,
    ) => Effect.Effect<C.SpaceRowAgentRunsResult, C.SpaceServiceError>;
    readonly setPageTemplate: (input: unknown) => Effect.Effect<{}, C.SpaceServiceError>;
    readonly listTemplates: (
      input: unknown,
    ) => Effect.Effect<C.SpaceAllPagesResult, C.SpaceServiceError>;
    readonly updatePage: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageUpdateResult, C.SpaceServiceError>;
    readonly applyBlockBatch: (
      input: unknown,
    ) => Effect.Effect<C.SpaceApplyBlockBatchResult, C.SpaceServiceError>;
    readonly createChildPage: (
      input: unknown,
    ) => Effect.Effect<C.SpaceCreateChildPageResult, C.SpaceServiceError>;
    readonly movePage: (
      input: unknown,
    ) => Effect.Effect<C.SpaceMovePageResult, C.SpaceServiceError>;
    readonly inspectStructure: (
      input: unknown,
    ) => Effect.Effect<C.SpaceInspectStructureResult, C.SpaceServiceError>;
    readonly moveBlocks: (
      input: unknown,
    ) => Effect.Effect<C.SpaceMoveBlocksResult, C.SpaceServiceError>;
    readonly captureContextSnapshot: (
      input: unknown,
    ) => Effect.Effect<SpaceContextCaptureResult, C.SpaceServiceError>;
    readonly resolveReference: (
      input: unknown,
    ) => Effect.Effect<C.SpaceReferenceResolveResult, C.SpaceServiceError>;
    readonly trashPage: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageRecoveryResult, C.SpaceServiceError>;
    readonly restorePage: (
      input: unknown,
    ) => Effect.Effect<C.SpacePageRecoveryResult, C.SpaceServiceError>;
    readonly permanentlyDeletePage: (
      input: unknown,
    ) => Effect.Effect<C.SpacePagePurgeResult, C.SpaceServiceError>;
    readonly listTrash: (
      input: unknown,
    ) => Effect.Effect<C.SpaceTrashListResult, C.SpaceServiceError>;
    readonly createDatabase: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDatabaseCreateResult, C.SpaceServiceError>;
    readonly updateDatabase: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDatabaseUpdateResult, C.SpaceServiceError>;
    readonly createDataSource: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDataSourceCreateResult, C.SpaceServiceError>;
    readonly updateDataSource: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDataSourceUpdateResult, C.SpaceServiceError>;
    readonly deleteDataSource: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDataSourceDeleteResult, C.SpaceServiceError>;
    readonly updateSchema: (
      input: unknown,
    ) => Effect.Effect<C.SpaceSchemaUpdateResult, C.SpaceServiceError>;
    readonly createView: (
      input: unknown,
    ) => Effect.Effect<C.SpaceViewCreateResult, C.SpaceServiceError>;
    readonly updateView: (
      input: unknown,
    ) => Effect.Effect<C.SpaceViewUpdateResult, C.SpaceServiceError>;
    readonly deleteView: (
      input: unknown,
    ) => Effect.Effect<C.SpaceViewDeleteResult, C.SpaceServiceError>;
    readonly createRows: (
      input: unknown,
    ) => Effect.Effect<C.SpaceRowsCreateResult, C.SpaceServiceError>;
    readonly updateRows: (
      input: unknown,
    ) => Effect.Effect<C.SpaceRowsUpdateResult, C.SpaceServiceError>;
    readonly moveRows: (
      input: unknown,
    ) => Effect.Effect<C.SpaceRowsMoveResult, C.SpaceServiceError>;
    readonly listDatabases: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDatabaseListResult, C.SpaceServiceError>;
    readonly getDatabase: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDatabaseGetResult, C.SpaceServiceError>;
    readonly queryDatabase: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDatabaseQueryResult, C.SpaceServiceError>;
    readonly getDatabaseRows: (
      input: unknown,
    ) => Effect.Effect<C.SpaceDatabaseRowGetResult, C.SpaceServiceError>;
    /** Ids and revisions of what changed, starting with `resync`; refused like a read before it streams. */
    readonly subscribeDatabaseChanges: (
      input: unknown,
    ) => Stream.Stream<C.SpaceDatabaseChangeEvent, C.SpaceServiceError>;
    /** Ids and revisions of changed pages, starting with `resync`; refused like a read before it streams. */
    readonly subscribePageChanges: (
      input: unknown,
    ) => Stream.Stream<C.SpacePageChangeEvent, C.SpaceServiceError>;
    /** Brings every queued formula and rollup value up to date; returns when the queue is empty. */
    readonly drainComputed: Effect.Effect<void, C.SpaceServiceError>;
    /**
     * One pass of the dead-database and orphan-view sweep; true while a purge made progress.
     * `between` runs after the read half and before the write half.
     */
    readonly sweepDatabases: (
      between?: Effect.Effect<void, C.SpaceServiceError>,
    ) => Effect.Effect<boolean, C.SpaceServiceError>;
    readonly lookupMutationReceipt: (
      input: unknown,
    ) => Effect.Effect<C.SpaceReceiptLookupResult, C.SpaceServiceError>;
    /** Replaces the page's share, which ends its previous link. */
    readonly replacePageShare: (share: SpacePageShare) => Effect.Effect<void, C.SpaceServiceError>;
    readonly stopPageShare: (pageId: C.SpacePageId) => Effect.Effect<void, C.SpaceServiceError>;
    readonly setPageShareResponses: (
      pageId: C.SpacePageId,
      on: boolean,
    ) => Effect.Effect<SpacePageShare | null, C.SpaceServiceError>;
    readonly findPageShare: (by: {
      readonly pageId: C.SpacePageId;
    }) => Effect.Effect<SpacePageShare | null, C.SpaceServiceError>;
    /**
     * The share behind a link and where the requested page sits in its tree, in one read.
     * `breadcrumb` is null when the page is not a live descendant of the root; `rootLive` says
     * whether the root itself still is.
     */
    readonly resolvePageShare: (input: {
      readonly shareId: SpacePageShareId;
      readonly pageId?: C.SpacePageId;
    }) => Effect.Effect<
      {
        readonly share: SpacePageShare;
        readonly pageId: C.SpacePageId;
        readonly breadcrumb: SpaceSharedPage["breadcrumb"] | null;
        readonly rootLive: boolean;
      } | null,
      C.SpaceServiceError
    >;
    /** Replaces the form view's link, which ends its previous one. The target must be a live form view. */
    readonly replaceFormLink: (link: SpaceFormLink) => Effect.Effect<void, C.SpaceServiceError>;
    readonly stopFormLink: (
      target: SpaceFormLinkTarget,
    ) => Effect.Effect<void, C.SpaceServiceError>;
    readonly findFormLink: (
      target: SpaceFormLinkTarget,
    ) => Effect.Effect<SpaceFormLink | null, C.SpaceServiceError>;
    readonly resolveFormLink: (
      linkId: SpaceFormLinkId,
    ) => Effect.Effect<SpaceFormLink | null, C.SpaceServiceError>;
    /** One window of the page's blocks; `cursor` continues from a previous window's `nextCursor`. */
    readonly readSharedPage: (input: {
      readonly rootPageId: C.SpacePageId;
      readonly expiresAt: string;
      readonly pageId: C.SpacePageId;
      readonly breadcrumb: SpaceSharedPage["breadcrumb"];
      readonly cursor?: string;
    }) => Effect.Effect<SpaceSharedPage, C.SpaceServiceError>;
    /** Resolves an asset only when a live block of the page references it. */
    readonly resolveSharedAssetFile: (input: {
      readonly pageId: C.SpacePageId;
      readonly assetId: C.SpaceAssetId;
    }) => Effect.Effect<ResolvedAssetFile, C.SpaceServiceError, Scope.Scope>;
    /**
     * Public database reads for a share. Each takes the share's root page, reads only (no write
     * lock), and answers or fails with `SpaceNotFoundError` for anything outside the shared tree.
     * Cursors are the raw engine cursors; the share service seals them before they leave.
     */
    readonly describeSharedForm: (input: {
      readonly rootPageId: C.SpacePageId;
      readonly pageId: C.SpacePageId;
      readonly blockId: C.SpaceBlockId;
      readonly viewId: C.SpaceViewId;
    }) => Effect.Effect<SpaceSharedForm, C.SpaceServiceError>;
    /** Anonymous form submission: validates against the form view's questions and creates one row through the mutation path. */
    readonly submitSharedForm: (input: {
      readonly rootPageId: C.SpacePageId;
      readonly pageId: C.SpacePageId;
      readonly blockId: C.SpaceBlockId;
      readonly viewId: C.SpaceViewId;
      readonly shareId: string;
      readonly submissionId: string;
      readonly answers: Readonly<Record<string, Json>>;
    }) => Effect.Effect<SharedFormOps.FormSubmitOutcome, C.SpaceServiceError>;
    readonly describeSharedDatabase: (input: {
      readonly rootPageId: C.SpacePageId;
      readonly pageId: C.SpacePageId;
      readonly blockId: C.SpaceBlockId;
    }) => Effect.Effect<SpaceSharedDatabase, C.SpaceServiceError>;
    readonly querySharedDatabase: (input: {
      readonly rootPageId: C.SpacePageId;
      readonly pageId: C.SpacePageId;
      readonly blockId: C.SpaceBlockId;
      readonly viewId: C.SpaceViewId;
      readonly params: QueryParams;
    }) => Effect.Effect<QueryOutcome, C.SpaceServiceError>;
    readonly readSharedDatabaseRow: (input: {
      readonly rootPageId: C.SpacePageId;
      readonly pageId: C.SpacePageId;
      readonly blockId: C.SpaceBlockId;
      readonly viewId: C.SpaceViewId;
      readonly rowId: C.SpacePageId;
      readonly cursor?: string;
      readonly timeZone?: string;
    }) => Effect.Effect<SpaceSharedDatabaseRowPage, C.SpaceServiceError>;
    /** An asset of a row body, only while the row passes the saved view's filter. */
    readonly resolveSharedRowAssetFile: (input: {
      readonly rootPageId: C.SpacePageId;
      readonly pageId: C.SpacePageId;
      readonly blockId: C.SpaceBlockId;
      readonly viewId: C.SpaceViewId;
      readonly rowId: C.SpacePageId;
      readonly assetId: C.SpaceAssetId;
    }) => Effect.Effect<ResolvedAssetFile, C.SpaceServiceError, Scope.Scope>;
  }
>()("t2/spaces/SpacesService") {}

const make = Effect.fn("SpacesService.make")(function* (
  dbPath: string,
  directories?: { readonly assetsDir: string; readonly stagingDir: string },
  options?: Runtime.RuntimeOptions,
) {
  const runtime = yield* Runtime.make(dbPath, directories, options);
  const assets = AssetOps.make(runtime);
  const lists = ListOps.make(runtime);
  const allPages = AllPagesOps.make(runtime);
  const templates = TemplateOps.make(runtime);
  const revisions = RevisionOps.make(runtime);
  const backlinks = BacklinkOps.make(runtime);
  const revisionDiffs = RevisionDiffOps.make(runtime);
  const pageSessions = PageSessionOps.make(runtime);
  const agentAsks = AgentAskOps.make(runtime);
  const rowAgentRuns = RowAgentRunOps.make(runtime);
  const reads = ReadOps.make(runtime);
  const synced = SyncedOps.make(runtime);
  const comments = CommentOps.make(runtime);
  const shares = ShareOps.make(runtime, assets);
  const formLinks = FormLinkOps.make(runtime);
  const sharedDatabases = SharedDatabaseOps.make(runtime, assets);
  const sharedForms = SharedFormOps.make(runtime);
  const mutations = MutationOps.make(runtime);
  const databaseReads = DatabaseReadOps.make(runtime);
  const databaseChanges = DatabaseChangeOps.make(runtime);
  const pageChanges = PageChangeOps.make(runtime);
  const maintenance = MaintenanceOps.make(runtime);
  return SpacesService.of({
    database: runtime.acquire,
    applyServerBlocks: mutations.applyServerBlocks,
    reclaimExistingStorage: maintenance.reclaimExistingStorage(),
    maintainAssets: maintenance.maintainAssets,
    createAssetUpload: assets.createAssetUpload,
    getAssetUpload: assets.getAssetUpload,
    discardAssetUpload: assets.discardAssetUpload,
    finalizeAssetUpload: assets.finalizeAssetUpload,
    getAssetMetadata: assets.getAssetMetadata,
    resolveAssetFile: assets.resolveAssetFile,
    receiveAssetUpload: assets.receiveAssetUpload,
    getCapability: maintenance.getCapability,
    checkAvailable: Effect.fn("SpacesService.checkAvailable")(function* (
      environmentId: EnvironmentId,
    ) {
      yield* runtime.checkEnvironment(yield* runtime.admit(), environmentId);
    }),
    search: reads.search,
    listSpaces: lists.listSpaces,
    listPages: lists.listPages,
    listAllPages: allPages.listAllPages,
    addPin: lists.addPin,
    removePin: lists.removePin,
    listPins: lists.listPins,
    recordRecent: lists.recordRecent,
    listRecents: lists.listRecents,
    listAssets: assets.listAssets,
    getPage: reads.getPage,
    readBlocks: reads.readBlocks,
    readSubtree: synced.readSubtree,
    unsyncBlocks: mutations.unsyncBlocks,
    appendBlocks: mutations.appendBlocks,
    listComments: comments.listComments,
    createCommentThread: mutations.createCommentThread,
    replyComment: mutations.replyComment,
    agentReplyComment: mutations.agentReplyComment,
    editComment: mutations.editComment,
    deleteComment: mutations.deleteComment,
    resolveCommentThread: mutations.resolveCommentThread,
    reopenCommentThread: mutations.reopenCommentThread,
    prepareCommentDispatch: comments.prepareCommentDispatch,
    recordCommentDispatch: comments.recordCommentDispatch,
    updateCommentDispatchRun: comments.updateCommentDispatchRun,
    listActiveCommentDispatches: comments.listActiveCommentDispatches,
    createSpace: mutations.createSpace,
    renameSpace: mutations.renameSpace,
    setDefaultSpace: mutations.setDefaultSpace,
    createPage: mutations.createPage,
    duplicatePage: mutations.duplicatePage,
    listPageRevisions: revisions.listPageRevisions,
    listPageBacklinks: backlinks.listPageBacklinks,
    diffPageRevisions: revisionDiffs.diffPageRevisions,
    restorePageRevision: mutations.restorePageRevision,
    listPageSessions: pageSessions.listPageSessions,
    recordPageReferences: pageSessions.recordPageReferences,
    prepareAgentAsk: agentAsks.prepareAgentAsk,
    recordAgentAsk: agentAsks.recordAgentAsk,
    prepareRowAgentRun: rowAgentRuns.prepareRowAgentRun,
    recordRowAgentRun: rowAgentRuns.recordRowAgentRun,
    listRowAgentRuns: rowAgentRuns.listRowAgentRuns,
    setPageTemplate: templates.setPageTemplate,
    listTemplates: templates.listTemplates,
    updatePage: mutations.updatePage,
    applyBlockBatch: mutations.applyBlockBatch,
    drainComputed: runtime.drainComputed(),
    sweepDatabases: runtime.sweepDatabases,
    lookupMutationReceipt: mutations.lookupMutationReceipt,
    createDatabase: mutations.createDatabase,
    updateDatabase: mutations.updateDatabase,
    createDataSource: mutations.createDataSource,
    updateDataSource: mutations.updateDataSource,
    deleteDataSource: mutations.deleteDataSource,
    updateSchema: mutations.updateSchema,
    createView: mutations.createView,
    updateView: mutations.updateView,
    deleteView: mutations.deleteView,
    createRows: mutations.createRows,
    updateRows: mutations.updateRows,
    moveRows: mutations.moveRows,
    listDatabases: databaseReads.listDatabases,
    getDatabase: databaseReads.getDatabase,
    queryDatabase: databaseReads.queryDatabase,
    getDatabaseRows: databaseReads.getDatabaseRows,
    subscribeDatabaseChanges: databaseChanges.subscribeDatabaseChanges,
    subscribePageChanges: pageChanges.subscribePageChanges,
    createChildPage: mutations.createChildPage,
    movePage: mutations.movePage,
    inspectStructure: reads.inspectStructure,
    moveBlocks: mutations.moveBlocks,
    resolveReference: reads.resolveReference,
    trashPage: mutations.trashPage,
    restorePage: mutations.restorePage,
    permanentlyDeletePage: mutations.permanentlyDeletePage,
    listTrash: lists.listTrash,
    captureContextSnapshot: reads.captureContextSnapshot,
    replacePageShare: shares.replacePageShare,
    stopPageShare: shares.stopPageShare,
    setPageShareResponses: shares.setPageShareResponses,
    findPageShare: shares.findPageShare,
    resolvePageShare: shares.resolvePageShare,
    replaceFormLink: formLinks.replaceFormLink,
    stopFormLink: formLinks.stopFormLink,
    findFormLink: formLinks.findFormLink,
    resolveFormLink: formLinks.resolveFormLink,
    readSharedPage: shares.readSharedPage,
    resolveSharedAssetFile: shares.resolveSharedAssetFile,
    describeSharedForm: sharedForms.describeSharedForm,
    submitSharedForm: sharedForms.submitSharedForm,
    describeSharedDatabase: sharedDatabases.describeSharedDatabase,
    querySharedDatabase: sharedDatabases.querySharedDatabase,
    readSharedDatabaseRow: sharedDatabases.readSharedDatabaseRow,
    resolveSharedRowAssetFile: sharedDatabases.resolveSharedRowAssetFile,
  });
});

export const layerFromPath = (
  dbPath: string,
  directories?: { readonly assetsDir: string; readonly stagingDir: string },
  options?: Runtime.RuntimeOptions,
) => Layer.effect(SpacesService, make(dbPath, directories, options));
