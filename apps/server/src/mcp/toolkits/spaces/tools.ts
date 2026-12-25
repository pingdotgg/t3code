import { McpCapabilityUnavailableError } from "@t2code/contracts/previewAutomation";
import { OrchestratorMcpFailure } from "@t2code/contracts/orchestratorMcp";
import {
  SpaceContextCaptureInput,
  SpaceContextCaptureResult,
} from "@t2code/contracts/composerContext";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Secrets from "../../../auth/ServerSecretStore.ts";
import * as SourceControlDrivers from "../../../sourceControl/builtInDrivers.ts";
import * as WorkspacePreviewRevisions from "../../../assets/WorkspacePreviewRevisions.ts";
import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as Config from "../../../config.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as Favicon from "../../../project/ProjectFaviconResolver.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as SpacesService from "../../../spaces/SpacesService.ts";
import { strictSpacePayload, type AdvertisedDocument } from "../../../spaces/InputCodec.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import { advertiseQuery, advertiseReceiptLookup, advertiseView } from "./advertise.ts";

const SpacesMcpError = Schema.Union([
  C.SpaceServiceError,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
]);
const failure = Schema.toEncoded(SpacesMcpError);
const dependencies = [
  Invocation.McpInvocationContext,
  SpacesService.SpacesService,
  ThreadManagement.ThreadManagementService,
  Secrets.ServerSecretStore,
  AssetSigner.AssetSigner,
  SecureRandom.SecureRandom,
  Digest.Digest,
  FileSystem.FileSystem,
  Path.Path,
  ChildProcessSpawner.ChildProcessSpawner,
  Config.ServerConfig,
  WorkspacePaths.WorkspacePaths,
  SourceControlDrivers.SourceControlDrivers,
  WorkspacePreviewRevisions.WorkspacePreviewRevisions,
  Favicon.ProjectFaviconResolver,
  Orchestrator.OrchestratorV2,
];
const structuredResult = Schema.makeFilter(
  (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value),
  { expected: "an MCP structured result object", toJsonSchema: () => [{ type: "object" }, true] },
);
const tool = <const N extends string, P extends Schema.Top, A extends Schema.Top>(
  name: N,
  parameters: P,
  success: A,
  description: string,
  operation?: string,
  destructive = false,
  writes = operation !== undefined,
  advertise?: (document: AdvertisedDocument) => AdvertisedDocument,
) =>
  Tool.make(name, {
    parameters: strictSpacePayload(
      parameters,
      operation ? (input) => ({ operation, input }) : undefined,
      advertise ?? true,
    ),
    success: success.check(structuredResult),
    failure,
    failureMode: "return",
    description: `${description} Input envelope <=1048576 JSON UTF-8 bytes; server policy applies.`,
    dependencies,
  })
    .annotate(Tool.Readonly, !writes)
    .annotate(Tool.Destructive, destructive);

const CommentsToolInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("list"),
    environmentId: EnvironmentId,
    pageId: C.SpacePageId,
    status: Schema.optionalKey(Schema.Literals(["open", "resolved"])),
    cursor: Schema.optionalKey(C.SpaceCursor),
  }),
  Schema.Struct({
    action: Schema.Literal("thread"),
    environmentId: EnvironmentId,
    commentThreadId: C.SpaceCommentThreadId,
  }),
  Schema.Struct({
    action: Schema.Literal("reply"),
    ...C.mutationInput,
    commentThreadId: C.SpaceCommentThreadId,
    text: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(C.SPACE_COMMENT_LIMITS.maxAgentReplyChars),
    ),
  }),
]);

export const SpacesToolkit = Toolkit.make(
  tool(
    "t2_spaces_assets_upload_create",
    C.SpaceAssetUploadCreateInput,
    C.SpaceAssetUploadCreateResult,
    "Reserve a staged upload using a stable requestId for this credential. POST exact bytes with Content-Length equal to expectedBytes to relativeUrl on this MCP server's HTTP origin; it is a bearer grant until expiresAt (epoch milliseconds). Then inspect status/finalize; no block is attached automatically.",
    undefined,
    false,
    true,
  ),
  tool(
    "t2_spaces_assets_upload_get",
    C.SpaceAssetUploadInput,
    C.SpaceAssetUploadStatus,
    "Inspect this credential's staged upload state/recoveryPending; no upload grant is returned. Expiry is epoch milliseconds.",
  ),
  tool(
    "t2_spaces_assets_upload_finalize",
    C.SpaceAssetUploadInput,
    C.SpaceAssetMetadata,
    "Finalize this credential's uploaded bytes, or recover its existing outcome. Returns ready metadata; does not attach a block. Retry the same uploadId; do not create a new reservation to guess a lost outcome.",
    undefined,
    false,
    true,
  ),
  tool(
    "t2_spaces_assets_get",
    C.SpaceAssetGetInput,
    C.SpaceAssetMetadata,
    "Read ready asset metadata by stable assetId; no filesystem path or inline bytes.",
  ),
  tool(
    "t2_spaces_assets_read_url",
    Schema.Struct({
      ...C.SpaceAssetGetInput.fields,
      disposition: Schema.optionalKey(Schema.Literals(["inline", "attachment"])),
    }),
    Schema.Struct({
      assetId: C.SpaceAssetId,
      relativeUrl: Schema.String,
      expiresAt: C.SpaceAssetUploadCreateResult.fields.expiresAt,
    }),
    "Mint a bearer read URL for a ready asset; resolve relativeUrl against this MCP server's HTTP origin. GET/HEAD and byte ranges use the existing signed route. Expiry is epoch milliseconds; disabled or unavailable assets can fail earlier. Do not log or share bearer URLs.",
  ),
  tool(
    "t2_spaces_list",
    C.SpaceListInput,
    C.SpaceListResult,
    "List spaces; at most 50 rows and 65536 JSON bytes per cursor window.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_create",
    C.SpaceCreateInput,
    C.SpaceCreateResult,
    "Create a space with the original mutationId and receiptEpoch.",
    "createSpace",
    false,
  ),
  tool(
    "t2_spaces_rename",
    C.SpaceRenameInput,
    C.SpaceRenameResult,
    "Rename a space using its current revision guard.",
    "renameSpace",
    true,
  ),
  tool(
    "t2_spaces_set_default",
    C.SpaceSetDefaultInput,
    C.SpaceSetDefaultResult,
    "Set the default space using both space revision guards.",
    "setDefaultSpace",
    true,
  ),
  tool(
    "t2_spaces_pages_list",
    C.SpacePageListInput,
    C.SpacePageListResult,
    "List current root or child pages; at most 50 rows and 65536 JSON bytes per cursor window.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_pages_get",
    C.SpacePageGetInput,
    C.SpacePageGetResult,
    "Read current page metadata and mutation admission; no block bodies.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_pages_create",
    C.SpacePageCreateInput.mapFields(Struct.omit(["blocks"])),
    C.SpacePageCreateResult,
    "Create a root page with the current root-order revision.",
    "createPage",
    false,
  ),
  tool(
    "t2_spaces_pages_duplicate",
    C.SpacePageDuplicateInput,
    C.SpacePageDuplicateResult,
    "Copy a page into a new page placed right after it (or at the end of destination.spaceId's root). includeSubpages copies sub-pages too. Database blocks become linked views; comments are not copied; unsupported blocks are skipped and counted. At most 25 pages and 1000 blocks.",
    "duplicatePage",
    false,
  ),
  tool(
    "t2_spaces_pages_update",
    C.SpacePageUpdateInput,
    C.SpacePageUpdateResult,
    "Update a page title with its expected revision.",
    "updatePage",
    true,
  ),
  tool(
    "t2_spaces_blocks_read",
    C.SpaceReadBlocksInput,
    C.SpaceReadBlocksResult,
    "Read a revision-checked block window; at most 100 blocks and 262144 JSON bytes.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_blocks_apply",
    C.SpaceApplyBlockBatchInput,
    C.SpaceApplyBlockBatchResult,
    "Apply insert/replace/delete batches with page revision, generation and original admission. Paragraph content uses runs:[{text,marks:[]}]; preserve opaque fields when replacing. Tabs: tabs:{} holds only tab_pane:{title,icon?} children; panes hold ordinary blocks. synced_block:{} holds original content; synced_ref:{sourceBlockId} mirrors one elsewhere and has no content: edit the original's page (t2_spaces_references_resolve finds it). table:{headerRow,rows:[[cell runs]]} is a simple table (same cell count per row, <=20 columns, <=100 rows; use it instead of a database for static data). column_list:{} holds 2-5 column:{} children that hold ordinary blocks. table_of_contents:{} lists the page's headings. bookmark:{url,title?,description?}. Conflicts are returned unchanged. The page owner may review your edits and reject some.",
    "applyBlockBatch",
    true,
  ),
  tool(
    "t2_spaces_pages_create_child",
    C.SpaceCreateChildPageInput,
    C.SpaceCreateChildPageResult,
    "Create a nested page and owner block using the parent revision and generation.",
    "createChildPage",
    false,
  ),
  tool(
    "t2_spaces_pages_move",
    C.SpaceMovePageInput,
    C.SpaceMovePageResult,
    "Move a page using guards from structure_inspect and the original mutation admission.",
    "movePage",
    true,
  ),
  tool(
    "t2_spaces_structure_inspect",
    C.SpaceInspectStructureInput,
    C.SpaceInspectStructureResult,
    "Inspect current source/destination structure and revision guards before a move or recovery operation.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_blocks_move",
    C.SpaceMoveBlocksInput,
    C.SpaceMoveBlocksResult,
    "Move blocks using guards from structure_inspect; stable block IDs are preserved.",
    "moveBlocks",
    true,
  ),
  tool(
    "t2_spaces_references_resolve",
    C.SpaceReferenceResolveInput,
    C.SpaceReferenceResolveResult,
    "Resolve current stable page/block identity, including moves, merges and unavailable outcomes; hints are not authority.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_context_capture",
    SpaceContextCaptureInput,
    SpaceContextCaptureResult,
    "Capture current page/block text in one bounded read: 8 pages, 256 inspected blocks, depth 16, 2 MiB inspected bytes; output 16000 UTF-16/32768 UTF-8 text, 100 block IDs, 65536 JSON bytes. Child pages are opt-in; no historical source retention or media bytes.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_pages_trash",
    C.SpacePageRecoveryInput,
    C.SpacePageRecoveryResult,
    "Trash a page subtree with guards from structure_inspect and original mutation admission.",
    "trashPage",
    true,
  ),
  tool(
    "t2_spaces_pages_restore",
    C.SpacePageRecoveryInput,
    C.SpacePageRecoveryResult,
    "Restore a trashed page subtree using current structure guards and original mutation admission.",
    "restorePage",
    false,
  ),
  tool(
    "t2_spaces_pages_permanently_delete",
    C.SpacePageRecoveryInput,
    C.SpacePagePurgeResult,
    "Permanently delete a trashed page subtree using current structure guards and original mutation admission.",
    "permanentlyDeletePage",
    true,
  ),
  tool(
    "t2_spaces_trash_list",
    C.SpaceTrashListInput,
    C.SpaceTrashListResult,
    "List trash metadata in bounded cursor windows; no source bodies.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_search",
    C.SpaceSearchInput.mapFields(Struct.omit(["prefix"])),
    C.SpaceSearchResult,
    "Search indexed current page/block text: canonical JSON query at most 256 UTF-8 bytes/8 terms; at most 50 hits/65536 JSON bytes. Mixed hits, opaque cursor, explicit building/unsupported outcomes; no kind filter or empty-query listing.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_databases_list",
    C.SpaceDatabaseListInput,
    C.SpaceDatabaseListResult,
    "List live databases, optionally in one space, with their data source ids. At most 50 rows per cursor window.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_databases_get",
    C.SpaceDatabaseGetInput,
    C.SpaceDatabaseGetResult,
    "Read one database: its data sources with the full schema (property id -> name, type, config; select and status options carry ids) and its saved views. Call this before querying or writing rows; rows, cells and filters use property ids and option ids, never names.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_databases_query",
    C.SpaceDatabaseQueryInput,
    C.SpaceDatabaseQueryResult,
    "Query rows of one data source through a saved view (viewId) or an ad hoc filter and sorts; filter, sorts and property ids are the ids from databases_get. Always windowed: at most 100 rows per call; continue with nextCursor. Use a filter instead of paging through everything. mode 'rows' returns rows; mode 'groups' returns bucket counts for a group. Filters are {and:[...]}, {or:[...]} or {property, operator, value}; text operators: equals, does_not_equal, contains, does_not_contain, starts_with, ends_with; number: equals, does_not_equal, greater_than, less_than, greater_than_or_equal_to, less_than_or_equal_to; select/status: equals, does_not_equal (value is an option id); multi_select and relation: contains, does_not_contain; checkbox: equals; date: equals, before, after, on_or_before, on_or_after (value 'YYYY-MM-DD' or {relative:'today'}) and within {direction:'past'|'next'|'this', unit:'day'|'week'|'month'|'year', count}; every type except checkbox also has is_empty and is_not_empty. timeZone (IANA) is required. Formula and rollup properties filter and sort as their result type (computed.queryType in databases_get); ones without it are display-only. Computed cells come back as {type, value}; relation cells are page ids with titles in relatedPages. scope.parentRowId lists a row's sub-items. include.preview (1-10, rows mode) adds the first body blocks of each row as row.preview, at most 25 rows per call.",
    undefined,
    false,
    undefined,
    advertiseQuery,
  ),
  tool(
    "t2_spaces_databases_rows_get",
    C.SpaceDatabaseRowGetInput,
    C.SpaceDatabaseRowGetResult,
    "Read one row's properties. The row's body is a page: read it with the page and block tools using the same pageId.",
    undefined,
    false,
  ),
  tool(
    "t2_spaces_databases_create",
    C.SpaceDatabaseCreateInput,
    C.SpaceDatabaseCreateResult,
    "Create a database with one data source, a title property named 'Name' and a table view. Pass properties to define more columns now; the result returns their ids in order. Pass appendToPageId to place it at the end of that page; without it the database is not visible until a database block is inserted for it.",
    "createDatabase",
    false,
  ),
  tool(
    "t2_spaces_databases_update",
    C.SpaceDatabaseUpdateInput,
    C.SpaceDatabaseUpdateResult,
    "Rename a database or change its icon.",
    "updateDatabase",
    true,
  ),
  tool(
    "t2_spaces_databases_data_sources_create",
    C.SpaceDataSourceCreateInput,
    C.SpaceDataSourceCreateResult,
    "Add another data source (table) to a database.",
    "createDataSource",
    false,
  ),
  tool(
    "t2_spaces_databases_data_sources_update",
    C.SpaceDataSourceUpdateInput,
    C.SpaceDataSourceUpdateResult,
    "Rename a data source, or set its sub-items parent property or default template.",
    "updateDataSource",
    true,
  ),
  tool(
    "t2_spaces_databases_schema_update",
    C.SpaceSchemaUpdateInput,
    C.SpaceSchemaUpdateResult,
    "Change a data source's schema with ordered operations: addProperty, updateProperty, changePropertyType, moveProperty, removeProperty, restoreProperty, addOption, updateOption, moveOption, removeOption. Renaming a property (updateProperty name) never changes rows; property and option ids stay the same. changePropertyType converts values where it can and clears the rest (clearedCells reports how many). removeProperty can be undone with restoreProperty; removeOption cannot be undone and clears that option from rows. Add an option before writing it into a row. The result's created[] gives the new property and option ids by operation index. Property config: relation {dataSourceId (any database), limit:'one'|'many', twoWay?:{propertyId: new id}} adds a synced twin property on the target; rollup {relationPropertyId, targetPropertyId, function: show_original|show_unique|count_all|count_values|count_unique|count_empty|count_not_empty|percent_empty|percent_not_empty|sum|average|median|min|max|range|earliest_date|latest_date|date_range|checked|unchecked|percent_checked|percent_unchecked, format?, decimals?}; formula {expression, format?, decimals?}. Formulas follow Notion's language: prop(\"Name\"), + - * / % ^ == != < > && || !, a ? b : c, if(c,a,b), ifs, let(x,v,body), lets, lists with lambdas using current and index (list.filter(current > 1).map(current * 2).sum()), dot-chaining (prop(\"Tags\").length()), relation properties give lists of pages (prop(\"Project\").first().prop(\"Name\")), text/number/date functions (contains, replace, round, formatDate, dateAdd, dateBetween, now, today, toNumber, format). Invalid formulas fail with SpaceDatabaseError whose detail is 'line:column message'; fix and resend. Computed properties are read-only for rows. agent_button {prompt, label?} is a Run agent button people click to start a session on that row; it has no value.",
    "updateSchema",
    true,
  ),
  tool(
    "t2_spaces_databases_views_create",
    C.SpaceViewCreateInput,
    C.SpaceViewCreateResult,
    "Create a saved view (table, board, list, gallery, calendar, timeline, chart, form or feed) of a data source with its filter, sorts, group and visible properties, using property ids. Pass block to add it as a tab of that database block. For a linked view of this data source on another page, create the view here, then insert a database block {databaseId, viewIds:[viewId]} on that page with the block tools. List and gallery views show rows as lines and cards; calendar needs layout.datePropertyId and timeline layout.startPropertyId. chart: group is the X axis; layout {chartType: bar|horizontal_bar|line|donut, y?: {property: a number property id, function: sum|average|median|min|max}}; without y it counts rows. form: layout.questions [{propertyId, label?, description?, required?}] in order; each submission creates a row. feed: rows as cards with layout.previewBlocks (0, 1, 3, 5 or 10) blocks of each row's body. chart, form and feed need capability features.databaseChartFormFeed.",
    "createView",
    false,
    undefined,
    advertiseView,
  ),
  tool(
    "t2_spaces_databases_views_update",
    C.SpaceViewUpdateInput,
    C.SpaceViewUpdateResult,
    "Change a view. Each field you pass replaces that field (null removes a filter or group); properties.set changes single columns by property id.",
    "updateView",
    true,
    undefined,
    advertiseView,
  ),
  tool(
    "t2_spaces_databases_views_delete",
    C.SpaceViewDeleteInput,
    C.SpaceViewDeleteResult,
    "Delete a view. Rows are not affected. The last view of a database cannot be deleted.",
    "deleteView",
    true,
  ),
  tool(
    "t2_spaces_databases_rows_create",
    C.SpaceRowsCreateInput,
    C.SpaceRowsCreateResult,
    "Create up to 100 rows. title sets the row's title; cells maps property id -> value: url/email/phone are strings; text is rich-text runs [{text, marks:[]}]; number is a number; checkbox is a boolean; select and status are one option id; multi_select is an array of option ids; date is {start:'YYYY-MM-DD' or ISO date-time, end?, timeZone?}; relation is an array of row page ids; files is [{name, url}]. created_time, last_edited_time, unique_id, formula and rollup are read-only. templateId on a row copies a row template's cells and body (templates are listed by databases_get). Sub-items: put the parent row's id in the data source's sub-items parent relation cell. Each row is also a page: write its body with the block tools using the returned pageId.",
    "createRows",
    false,
  ),
  tool(
    "t2_spaces_databases_rows_update",
    C.SpaceRowsUpdateInput,
    C.SpaceRowsUpdateResult,
    "Set or clear properties of up to 100 rows. Only the properties you pass change; null clears one. Keys are property ids and value shapes are the same as for creating rows. Last writer wins per property. To trash a row use t2_spaces_pages_trash with its pageId.",
    "updateRows",
    false,
  ),
  tool(
    "t2_spaces_databases_rows_move",
    C.SpaceRowsMoveInput,
    C.SpaceRowsMoveResult,
    "Change the manual order of rows inside their data source.",
    "moveRows",
    false,
  ),
  tool(
    "t2_spaces_comments",
    CommentsToolInput,
    Schema.Union([C.SpaceCommentsListResult, C.SpaceCommentMutationResult]),
    "Comments on Spaces pages. list: pageId (status open|resolved, cursor); thread: one commentThreadId. Both return threads with anchors, comments, authors and mutationAdmission. reply: commentThreadId and text, with a new mutationId and receiptEpoch from mutationAdmission.epoch; posts as you in that thread. You cannot resolve comments; the user does.",
    undefined,
    false,
    true,
  ),
  tool(
    "t2_spaces_receipts_get",
    C.SpaceReceiptLookupInput,
    C.SpaceReceiptLookupResult,
    "Look up the retained outcome of the exact original mutation request; never mint IDs, epochs or refresh guards.",
    undefined,
    false,
    undefined,
    advertiseReceiptLookup,
  ),
  tool(
    "t2_spaces_capability",
    Schema.Struct({ environmentId: EnvironmentId }),
    Schema.Struct({ capability: Schema.NullOr(C.SpaceCapability) }),
    "Read installed Spaces capabilities; capability is null while disabled or unavailable.",
  ),
);
