import {
  RpcScopeAuthorization,
  WS_METHODS,
  WsSpacesListRpc,
  WsSpacesCreateRpc,
  WsSpacesRenameRpc,
  WsSpacesSetDefaultRpc,
  WsSpacesPagesListRpc,
  WsSpacesPagesListAllRpc,
  WsSpacesPinsAddRpc,
  WsSpacesPinsRemoveRpc,
  WsSpacesPinsListRpc,
  WsSpacesRecentsRecordRpc,
  WsSpacesRecentsListRpc,
  WsSpacesPagesGetRpc,
  WsSpacesPagesCreateRpc,
  WsSpacesPagesUpdateRpc,
  WsSpacesPagesDuplicateRpc,
  WsSpacesTemplatesSetRpc,
  WsSpacesPagesRevisionsRpc,
  WsSpacesPagesBacklinksRpc,
  WsSpacesPagesRevisionDiffRpc,
  WsSpacesPagesRestoreRevisionRpc,
  WsSpacesPageSessionsListRpc,
  WsSpacesTemplatesListRpc,
  WsSpacesBlocksReadRpc,
  WsSpacesBlocksApplyRpc,
  WsSpacesBlocksReadSubtreeRpc,
  WsSpacesBlocksUnsyncRpc,
  WsSpacesBlocksAppendRpc,
  WsSpacesReceiptsGetRpc,
  WsSpacesAssetsUploadCreateRpc,
  WsSpacesAssetsUploadGetRpc,
  WsSpacesAssetsUploadFinalizeRpc,
  WsSpacesAssetsGetRpc,
  WsSpacesAssetsListRpc,
  WsSpacesPagesCreateChildRpc,
  WsSpacesPagesMoveRpc,
  WsSpacesStructureInspectRpc,
  WsSpacesBlocksMoveRpc,
  WsSpacesReferencesResolveRpc,
  WsSpacesPagesTrashRpc,
  WsSpacesPagesRestoreRpc,
  WsSpacesPagesPermanentlyDeleteRpc,
  WsSpacesTrashListRpc,
  WsSpacesSearchRpc,
  WsSpacesContextCaptureRpc,
  WsSpacesDatabasesListRpc,
  WsSpacesDatabasesGetRpc,
  WsSpacesDatabasesQueryRpc,
  WsSpacesDatabasesSubscribeChangesRpc,
  WsSpacesPagesSubscribeChangesRpc,
  WsSpacesDatabasesRowsGetRpc,
  WsSpacesDatabasesRowsAgentRunsRpc,
  WsSpacesDatabasesCreateRpc,
  WsSpacesDatabasesUpdateRpc,
  WsSpacesDatabasesDataSourcesCreateRpc,
  WsSpacesDatabasesDataSourcesUpdateRpc,
  WsSpacesDatabasesDataSourcesDeleteRpc,
  WsSpacesDatabasesSchemaUpdateRpc,
  WsSpacesDatabasesViewsCreateRpc,
  WsSpacesDatabasesViewsUpdateRpc,
  WsSpacesDatabasesViewsDeleteRpc,
  WsSpacesDatabasesRowsCreateRpc,
  WsSpacesDatabasesRowsUpdateRpc,
  WsSpacesDatabasesRowsMoveRpc,
  WsSpacesCommentsListRpc,
  WsSpacesCommentsCreateRpc,
  WsSpacesCommentsReplyRpc,
  WsSpacesCommentsEditRpc,
  WsSpacesCommentsDeleteRpc,
  WsSpacesCommentsResolveRpc,
  WsSpacesCommentsReopenRpc,
} from "@t2code/contracts/rpc";
import { SpaceContextCaptureInput } from "@t2code/contracts/composerContext";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as RpcGroup from "effect/rpc/RpcGroup";

import * as SpacesService from "./SpacesService.ts";
import { strictSpacePayload as strictPayload } from "./InputCodec.ts";

export const group = RpcGroup.make(
  WsSpacesAssetsUploadCreateRpc.setPayload(strictPayload(C.SpaceAssetUploadCreateInput)),
  WsSpacesAssetsUploadGetRpc.setPayload(strictPayload(C.SpaceAssetUploadInput)),
  WsSpacesAssetsUploadFinalizeRpc.setPayload(strictPayload(C.SpaceAssetUploadInput)),
  WsSpacesAssetsGetRpc.setPayload(strictPayload(C.SpaceAssetGetInput)),
  WsSpacesAssetsListRpc.setPayload(strictPayload(C.SpaceAssetListInput)),
  WsSpacesContextCaptureRpc.setPayload(strictPayload(SpaceContextCaptureInput)),
  WsSpacesListRpc.setPayload(strictPayload(C.SpaceListInput)),
  WsSpacesCreateRpc.setPayload(
    strictPayload(C.SpaceCreateInput, (input) => ({ operation: "createSpace", input })),
  ),
  WsSpacesRenameRpc.setPayload(
    strictPayload(C.SpaceRenameInput, (input) => ({ operation: "renameSpace", input })),
  ),
  WsSpacesSetDefaultRpc.setPayload(
    strictPayload(C.SpaceSetDefaultInput, (input) => ({ operation: "setDefaultSpace", input })),
  ),
  WsSpacesPagesListRpc.setPayload(strictPayload(C.SpacePageListInput)),
  WsSpacesPagesListAllRpc.setPayload(strictPayload(C.SpaceAllPagesInput)),
  WsSpacesPinsAddRpc.setPayload(strictPayload(C.SpacePageGetInput)),
  WsSpacesPinsRemoveRpc.setPayload(strictPayload(C.SpacePageGetInput)),
  WsSpacesPinsListRpc.setPayload(strictPayload(C.SpaceListInput)),
  WsSpacesRecentsRecordRpc.setPayload(strictPayload(C.SpacePageGetInput)),
  WsSpacesRecentsListRpc.setPayload(strictPayload(C.SpaceListInput)),

  WsSpacesPagesGetRpc.setPayload(strictPayload(C.SpacePageGetInput)),
  WsSpacesPagesCreateRpc.setPayload(
    strictPayload(C.SpacePageCreateInput, (input) => ({ operation: "createPage", input })),
  ),
  WsSpacesPagesUpdateRpc.setPayload(
    strictPayload(C.SpacePageUpdateInput, (input) => ({ operation: "updatePage", input })),
  ),
  WsSpacesPagesDuplicateRpc.setPayload(
    strictPayload(C.SpacePageDuplicateInput, (input) => ({ operation: "duplicatePage", input })),
  ),
  WsSpacesPagesRevisionsRpc.setPayload(strictPayload(C.SpacePageRevisionsInput)),
  WsSpacesPagesBacklinksRpc.setPayload(strictPayload(C.SpacePageBacklinksInput)),
  WsSpacesPagesRevisionDiffRpc.setPayload(strictPayload(C.SpacePageRevisionDiffInput)),
  WsSpacesPagesRestoreRevisionRpc.setPayload(
    strictPayload(C.SpacePageRestoreRevisionInput, (input) => ({
      operation: "restoreRevision",
      input,
    })),
  ),
  WsSpacesPageSessionsListRpc.setPayload(strictPayload(C.SpacePageSessionsInput)),
  WsSpacesTemplatesSetRpc.setPayload(strictPayload(C.SpaceTemplateSetInput)),
  WsSpacesTemplatesListRpc.setPayload(strictPayload(C.SpaceTemplateListInput)),
  WsSpacesBlocksReadRpc.setPayload(strictPayload(C.SpaceReadBlocksInput)),
  WsSpacesBlocksApplyRpc.setPayload(
    strictPayload(C.SpaceApplyBlockBatchInput, (input) => ({
      operation: "applyBlockBatch",
      input,
    })),
  ),
  WsSpacesBlocksReadSubtreeRpc.setPayload(strictPayload(C.SpaceReadSubtreeInput)),
  WsSpacesBlocksUnsyncRpc.setPayload(
    strictPayload(C.SpaceUnsyncInput, (input) => ({ operation: "unsyncBlocks", input })),
  ),
  WsSpacesBlocksAppendRpc.setPayload(
    strictPayload(C.SpaceBlocksAppendInput, (input) => ({ operation: "appendBlocks", input })),
  ),
  WsSpacesReceiptsGetRpc.setPayload(strictPayload(C.SpaceReceiptLookupInput)),
  WsSpacesPagesCreateChildRpc.setPayload(
    strictPayload(C.SpaceCreateChildPageInput, (input) => ({
      operation: "createChildPage",
      input,
    })),
  ),
  WsSpacesPagesMoveRpc.setPayload(
    strictPayload(C.SpaceMovePageInput, (input) => ({ operation: "movePage", input })),
  ),
  WsSpacesStructureInspectRpc.setPayload(strictPayload(C.SpaceInspectStructureInput)),
  WsSpacesBlocksMoveRpc.setPayload(
    strictPayload(C.SpaceMoveBlocksInput, (input) => ({ operation: "moveBlocks", input })),
  ),
  WsSpacesReferencesResolveRpc.setPayload(strictPayload(C.SpaceReferenceResolveInput)),
  WsSpacesPagesTrashRpc.setPayload(
    strictPayload(C.SpacePageRecoveryInput, (input) => ({ operation: "trashPage", input })),
  ),
  WsSpacesPagesRestoreRpc.setPayload(
    strictPayload(C.SpacePageRecoveryInput, (input) => ({ operation: "restorePage", input })),
  ),
  WsSpacesPagesPermanentlyDeleteRpc.setPayload(
    strictPayload(C.SpacePageRecoveryInput, (input) => ({
      operation: "permanentlyDeletePage",
      input,
    })),
  ),
  WsSpacesSearchRpc.setPayload(strictPayload(C.SpaceSearchInput)),
  WsSpacesTrashListRpc.setPayload(strictPayload(C.SpaceTrashListInput)),
  WsSpacesDatabasesListRpc.setPayload(strictPayload(C.SpaceDatabaseListInput)),
  WsSpacesDatabasesGetRpc.setPayload(strictPayload(C.SpaceDatabaseGetInput)),
  WsSpacesDatabasesQueryRpc.setPayload(strictPayload(C.SpaceDatabaseQueryInput)),
  WsSpacesDatabasesSubscribeChangesRpc.setPayload(
    strictPayload(C.SpaceDatabaseChangesSubscribeInput),
  ),
  WsSpacesPagesSubscribeChangesRpc.setPayload(strictPayload(C.SpacePageChangesSubscribeInput)),
  WsSpacesDatabasesRowsGetRpc.setPayload(strictPayload(C.SpaceDatabaseRowGetInput)),
  WsSpacesDatabasesRowsAgentRunsRpc.setPayload(strictPayload(C.SpaceRowAgentRunsInput)),
  WsSpacesDatabasesCreateRpc.setPayload(
    strictPayload(C.SpaceDatabaseCreateInput, (input) => ({ operation: "createDatabase", input })),
  ),
  WsSpacesDatabasesUpdateRpc.setPayload(
    strictPayload(C.SpaceDatabaseUpdateInput, (input) => ({ operation: "updateDatabase", input })),
  ),
  WsSpacesDatabasesDataSourcesCreateRpc.setPayload(
    strictPayload(C.SpaceDataSourceCreateInput, (input) => ({
      operation: "createDataSource",
      input,
    })),
  ),
  WsSpacesDatabasesDataSourcesUpdateRpc.setPayload(
    strictPayload(C.SpaceDataSourceUpdateInput, (input) => ({
      operation: "updateDataSource",
      input,
    })),
  ),
  WsSpacesDatabasesDataSourcesDeleteRpc.setPayload(
    strictPayload(C.SpaceDataSourceDeleteInput, (input) => ({
      operation: "deleteDataSource",
      input,
    })),
  ),
  WsSpacesDatabasesSchemaUpdateRpc.setPayload(
    strictPayload(C.SpaceSchemaUpdateInput, (input) => ({ operation: "updateSchema", input })),
  ),
  WsSpacesDatabasesViewsCreateRpc.setPayload(
    strictPayload(C.SpaceViewCreateInput, (input) => ({ operation: "createView", input })),
  ),
  WsSpacesDatabasesViewsUpdateRpc.setPayload(
    strictPayload(C.SpaceViewUpdateInput, (input) => ({ operation: "updateView", input })),
  ),
  WsSpacesDatabasesViewsDeleteRpc.setPayload(
    strictPayload(C.SpaceViewDeleteInput, (input) => ({ operation: "deleteView", input })),
  ),
  WsSpacesDatabasesRowsCreateRpc.setPayload(
    strictPayload(C.SpaceRowsCreateInput, (input) => ({ operation: "createRows", input })),
  ),
  WsSpacesDatabasesRowsUpdateRpc.setPayload(
    strictPayload(C.SpaceRowsUpdateInput, (input) => ({ operation: "updateRows", input })),
  ),
  WsSpacesDatabasesRowsMoveRpc.setPayload(
    strictPayload(C.SpaceRowsMoveInput, (input) => ({ operation: "moveRows", input })),
  ),
  WsSpacesCommentsListRpc.setPayload(strictPayload(C.SpaceCommentsListInput)),
  WsSpacesCommentsCreateRpc.setPayload(
    strictPayload(C.SpaceCommentThreadCreateInput, (input) => ({
      operation: "createCommentThread",
      input,
    })),
  ),
  WsSpacesCommentsReplyRpc.setPayload(
    strictPayload(C.SpaceCommentReplyInput, (input) => ({ operation: "replyComment", input })),
  ),
  WsSpacesCommentsEditRpc.setPayload(
    strictPayload(C.SpaceCommentEditInput, (input) => ({ operation: "editComment", input })),
  ),
  WsSpacesCommentsDeleteRpc.setPayload(
    strictPayload(C.SpaceCommentDeleteInput, (input) => ({ operation: "deleteComment", input })),
  ),
  WsSpacesCommentsResolveRpc.setPayload(
    strictPayload(C.SpaceCommentThreadStatusInput, (input) => ({
      operation: "resolveCommentThread",
      input,
    })),
  ),
  WsSpacesCommentsReopenRpc.setPayload(
    strictPayload(C.SpaceCommentThreadStatusInput, (input) => ({
      operation: "reopenCommentThread",
      input,
    })),
  ),
).middleware(RpcScopeAuthorization);

export const handlers = Effect.fn("SpacesRpc.handlers")(function* (callerId: string) {
  const service = yield* SpacesService.SpacesService;
  return group.of({
    [WS_METHODS.spacesAssetsUploadCreate]: (input) => service.createAssetUpload(input, callerId),
    [WS_METHODS.spacesAssetsUploadGet]: (input) => service.getAssetUpload(input, callerId),
    [WS_METHODS.spacesAssetsUploadFinalize]: (input) =>
      service.finalizeAssetUpload(input, callerId),
    [WS_METHODS.spacesAssetsGet]: (input) => service.getAssetMetadata(input),
    [WS_METHODS.spacesAssetsList]: (input) => service.listAssets(input),
    [WS_METHODS.spacesContextCapture]: (input) => service.captureContextSnapshot(input),
    [WS_METHODS.spacesList]: (input) => service.listSpaces(input),
    [WS_METHODS.spacesCreate]: (input) => service.createSpace(input),
    [WS_METHODS.spacesRename]: (input) => service.renameSpace(input),
    [WS_METHODS.spacesSetDefault]: (input) => service.setDefaultSpace(input),
    [WS_METHODS.spacesPagesList]: (input) => service.listPages(input),
    [WS_METHODS.spacesPagesListAll]: (input) => service.listAllPages(input),
    [WS_METHODS.spacesPinsAdd]: (input) => service.addPin(input),
    [WS_METHODS.spacesPinsRemove]: (input) => service.removePin(input),
    [WS_METHODS.spacesPinsList]: (input) => service.listPins(input),
    [WS_METHODS.spacesRecentsRecord]: (input) => service.recordRecent(input),
    [WS_METHODS.spacesRecentsList]: (input) => service.listRecents(input),

    [WS_METHODS.spacesPagesGet]: (input) => service.getPage(input),
    [WS_METHODS.spacesPagesCreate]: (input) => service.createPage(input),
    [WS_METHODS.spacesPagesUpdate]: (input) => service.updatePage(input),
    [WS_METHODS.spacesPagesDuplicate]: (input) => service.duplicatePage(input),
    [WS_METHODS.spacesPagesRevisions]: (input) => service.listPageRevisions(input),
    [WS_METHODS.spacesPagesBacklinks]: (input) => service.listPageBacklinks(input),
    [WS_METHODS.spacesPagesRevisionDiff]: (input) => service.diffPageRevisions(input),
    [WS_METHODS.spacesPagesRestoreRevision]: (input) => service.restorePageRevision(input),
    [WS_METHODS.spacesPageSessionsList]: (input) => service.listPageSessions(input),
    [WS_METHODS.spacesTemplatesSet]: (input) => service.setPageTemplate(input),
    [WS_METHODS.spacesTemplatesList]: (input) => service.listTemplates(input),
    [WS_METHODS.spacesBlocksRead]: (input) => service.readBlocks(input),
    [WS_METHODS.spacesBlocksApply]: (input) => service.applyBlockBatch(input),
    [WS_METHODS.spacesBlocksReadSubtree]: (input) => service.readSubtree(input),
    [WS_METHODS.spacesBlocksUnsync]: (input) => service.unsyncBlocks(input),
    [WS_METHODS.spacesBlocksAppend]: (input) => service.appendBlocks(input),
    [WS_METHODS.spacesReceiptsGet]: (input) => service.lookupMutationReceipt(input),
    [WS_METHODS.spacesPagesCreateChild]: (input) => service.createChildPage(input),
    [WS_METHODS.spacesPagesMove]: (input) => service.movePage(input),
    [WS_METHODS.spacesStructureInspect]: (input) => service.inspectStructure(input),
    [WS_METHODS.spacesBlocksMove]: (input) => service.moveBlocks(input),
    [WS_METHODS.spacesReferencesResolve]: (input) => service.resolveReference(input),
    [WS_METHODS.spacesPagesTrash]: (input) => service.trashPage(input),
    [WS_METHODS.spacesPagesRestore]: (input) => service.restorePage(input),
    [WS_METHODS.spacesPagesPermanentlyDelete]: (input) => service.permanentlyDeletePage(input),
    [WS_METHODS.spacesSearch]: (input) => service.search(input),
    [WS_METHODS.spacesTrashList]: (input) => service.listTrash(input),
    [WS_METHODS.spacesDatabasesList]: (input) => service.listDatabases(input),
    [WS_METHODS.spacesDatabasesGet]: (input) => service.getDatabase(input),
    [WS_METHODS.spacesDatabasesQuery]: (input) => service.queryDatabase(input),
    [WS_METHODS.spacesDatabasesSubscribeChanges]: (input) =>
      service.subscribeDatabaseChanges(input),
    [WS_METHODS.spacesPagesSubscribeChanges]: (input) => service.subscribePageChanges(input),
    [WS_METHODS.spacesDatabasesRowsGet]: (input) => service.getDatabaseRows(input),
    [WS_METHODS.spacesDatabasesRowsAgentRuns]: (input) => service.listRowAgentRuns(input),
    [WS_METHODS.spacesDatabasesCreate]: (input) => service.createDatabase(input),
    [WS_METHODS.spacesDatabasesUpdate]: (input) => service.updateDatabase(input),
    [WS_METHODS.spacesDatabasesDataSourcesCreate]: (input) => service.createDataSource(input),
    [WS_METHODS.spacesDatabasesDataSourcesUpdate]: (input) => service.updateDataSource(input),
    [WS_METHODS.spacesDatabasesDataSourcesDelete]: (input) => service.deleteDataSource(input),
    [WS_METHODS.spacesDatabasesSchemaUpdate]: (input) => service.updateSchema(input),
    [WS_METHODS.spacesDatabasesViewsCreate]: (input) => service.createView(input),
    [WS_METHODS.spacesDatabasesViewsUpdate]: (input) => service.updateView(input),
    [WS_METHODS.spacesDatabasesViewsDelete]: (input) => service.deleteView(input),
    [WS_METHODS.spacesDatabasesRowsCreate]: (input) => service.createRows(input),
    [WS_METHODS.spacesDatabasesRowsUpdate]: (input) => service.updateRows(input),
    [WS_METHODS.spacesDatabasesRowsMove]: (input) => service.moveRows(input),
    [WS_METHODS.spacesCommentsList]: (input) => service.listComments(input),
    [WS_METHODS.spacesCommentsCreate]: (input) => service.createCommentThread(input),
    [WS_METHODS.spacesCommentsReply]: (input) => service.replyComment(input),
    [WS_METHODS.spacesCommentsEdit]: (input) => service.editComment(input),
    [WS_METHODS.spacesCommentsDelete]: (input) => service.deleteComment(input),
    [WS_METHODS.spacesCommentsResolve]: (input) => service.resolveCommentThread(input),
    [WS_METHODS.spacesCommentsReopen]: (input) => service.reopenCommentThread(input),
  });
});
