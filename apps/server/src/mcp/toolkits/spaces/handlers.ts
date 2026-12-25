import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import { issueAssetUrl } from "../../../assets/AssetAccess.ts";
import * as Effect from "effect/Effect";
import { agentActor, withSpaceActor } from "../../../spaces/Actor.ts";
import * as SpacesService from "../../../spaces/SpacesService.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SpacesToolkit } from "./tools.ts";

// Registration and SpacesService already own tracing for this transport adapter.
const invoke = Effect.fnUntraced(function* <A, R>(
  input: { readonly environmentId: EnvironmentId } | C.SpaceReceiptLookupInput,
  run: (
    service: SpacesService.SpacesService["Service"],
    scope: Invocation.McpInvocationScope,
  ) => Effect.Effect<A, C.SpaceServiceError, R>,
) {
  const scope = yield* Invocation.requireMcpCapability("spaces");
  const environmentId =
    "request" in input ? input.request.input.environmentId : input.environmentId;
  if (environmentId !== scope.environmentId)
    return yield* new C.SpaceEnvironmentMismatchError({ environmentId: scope.environmentId });
  const service = yield* SpacesService.SpacesService;
  return yield* run(service, scope).pipe(withSpaceActor(agentActor(scope)));
});
const invokeAsset = Effect.fnUntraced(function* <A, R>(
  input: { readonly environmentId: EnvironmentId },
  run: (
    service: SpacesService.SpacesService["Service"],
    scope: Invocation.McpInvocationScope,
  ) => Effect.Effect<A, C.SpaceServiceError, R>,
) {
  return yield* invoke(input, (service, scope) =>
    Effect.gen(function* () {
      const capability = yield* service.getCapability(input.environmentId);
      if (capability?.version !== 2 || capability.features?.assets !== true)
        return yield* new C.SpacesUnavailableError({ stage: "initializing" });
      return yield* run(service, scope);
    }),
  );
});
const assetCaller = Effect.fnUntraced(function* (scope: Invocation.McpInvocationScope) {
  const digester = yield* Digest.Digest;
  const caller = yield* digester
    .digest(Digest.sha256, new TextEncoder().encode(scope.requestNamespace))
    .pipe(Effect.mapError((cause) => new C.SpaceAssetError({ reason: "io_failed", cause })));
  return `mcp:${Hex.encode(caller)}`;
});
const isServiceError = Schema.is(C.SpaceServiceError);
export const layer = McpToolAccess.toLayer(SpacesToolkit, {
  t2_spaces_assets_upload_create: McpToolAccess.writesWithCapability((input) =>
    invokeAsset(input, (service, scope) =>
      assetCaller(scope).pipe(Effect.flatMap((caller) => service.createAssetUpload(input, caller))),
    ),
  ),
  t2_spaces_assets_upload_get: McpToolAccess.reads((input) =>
    invokeAsset(input, (service, scope) =>
      assetCaller(scope).pipe(Effect.flatMap((caller) => service.getAssetUpload(input, caller))),
    ),
  ),
  t2_spaces_assets_upload_finalize: McpToolAccess.writesWithCapability((input) =>
    invokeAsset(input, (service, scope) =>
      assetCaller(scope).pipe(
        Effect.flatMap((caller) => service.finalizeAssetUpload(input, caller)),
      ),
    ),
  ),
  t2_spaces_assets_get: McpToolAccess.reads((input) =>
    invokeAsset(input, (service) => service.getAssetMetadata(input)),
  ),
  t2_spaces_assets_read_url: McpToolAccess.reads((input) =>
    invokeAsset(input, () =>
      issueAssetUrl({ resource: { _tag: "spaces-asset", ...input } }).pipe(
        Effect.map(({ relativeUrl, expiresAt }) => ({
          assetId: input.assetId,
          relativeUrl,
          expiresAt,
        })),
        Effect.mapError((error) =>
          isServiceError(error) ? error : new C.SpaceAssetError({ reason: "io_failed" }),
        ),
      ),
    ),
  ),
  t2_spaces_list: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.listSpaces(input)),
  ),
  t2_spaces_create: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.createSpace(input)),
  ),
  t2_spaces_rename: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.renameSpace(input)),
  ),
  t2_spaces_set_default: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.setDefaultSpace(input)),
  ),
  t2_spaces_pages_list: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.listPages(input)),
  ),
  t2_spaces_pages_get: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.getPage(input)),
  ),
  t2_spaces_pages_create: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.createPage(input)),
  ),
  t2_spaces_pages_duplicate: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.duplicatePage(input)),
  ),
  t2_spaces_pages_update: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.updatePage(input)),
  ),
  t2_spaces_blocks_read: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.readBlocks(input)),
  ),
  t2_spaces_blocks_apply: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.applyBlockBatch(input)),
  ),
  t2_spaces_pages_create_child: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.createChildPage(input)),
  ),
  t2_spaces_pages_move: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.movePage(input)),
  ),
  t2_spaces_structure_inspect: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.inspectStructure(input)),
  ),
  t2_spaces_blocks_move: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.moveBlocks(input)),
  ),
  t2_spaces_references_resolve: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.resolveReference(input)),
  ),
  t2_spaces_context_capture: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.captureContextSnapshot(input)),
  ),
  t2_spaces_pages_trash: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.trashPage(input)),
  ),
  t2_spaces_pages_restore: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.restorePage(input)),
  ),
  t2_spaces_pages_permanently_delete: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.permanentlyDeletePage(input)),
  ),
  t2_spaces_trash_list: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.listTrash(input)),
  ),
  t2_spaces_search: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.search(input)),
  ),
  t2_spaces_databases_list: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.listDatabases(input)),
  ),
  t2_spaces_databases_get: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.getDatabase(input)),
  ),
  t2_spaces_databases_query: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.queryDatabase(input)),
  ),
  t2_spaces_databases_rows_get: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.getDatabaseRows(input)),
  ),
  t2_spaces_databases_create: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.createDatabase(input)),
  ),
  t2_spaces_databases_update: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.updateDatabase(input)),
  ),
  t2_spaces_databases_data_sources_create: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.createDataSource(input)),
  ),
  t2_spaces_databases_data_sources_update: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.updateDataSource(input)),
  ),
  t2_spaces_databases_schema_update: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.updateSchema(input)),
  ),
  t2_spaces_databases_views_create: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.createView(input)),
  ),
  t2_spaces_databases_views_update: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.updateView(input)),
  ),
  t2_spaces_databases_views_delete: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.deleteView(input)),
  ),
  t2_spaces_databases_rows_create: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.createRows(input)),
  ),
  t2_spaces_databases_rows_update: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.updateRows(input)),
  ),
  t2_spaces_databases_rows_move: McpToolAccess.writesWithCapability((input) =>
    invoke(input, (service) => service.moveRows(input)),
  ),
  t2_spaces_comments: McpToolAccess.either(
    (input) => input.action === "reply",
    McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        if (input.action !== "reply") return yield* Effect.die("comments reply expected");
        const { thread } = yield* Invocation.McpInvocationContext;
        if (thread === undefined) return yield* Effect.die("actsAsCaller guarantees a thread");
        return yield* invoke(input, (service) =>
          service.agentReplyComment(
            {
              environmentId: input.environmentId,
              mutationId: input.mutationId,
              receiptEpoch: input.receiptEpoch,
              commentThreadId: input.commentThreadId,
              body: [{ text: input.text.trimEnd(), marks: [] }],
            },
            thread.threadId,
          ),
        );
      }),
    ),
    McpToolAccess.reads((input) =>
      input.action === "reply"
        ? Effect.die("comments list or thread expected")
        : invoke(input, (service) =>
            service.listComments(
              input.action === "thread"
                ? { environmentId: input.environmentId, commentThreadId: input.commentThreadId }
                : {
                    environmentId: input.environmentId,
                    pageId: input.pageId,
                    status: input.status ?? "open",
                    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                  },
            ),
          ),
    ),
  ),
  t2_spaces_receipts_get: McpToolAccess.reads((input) =>
    invoke(input, (service) => service.lookupMutationReceipt(input)),
  ),
  t2_spaces_capability: McpToolAccess.reads((input) =>
    invoke(input, (service) =>
      service.getCapability(input.environmentId).pipe(Effect.map((capability) => ({ capability }))),
    ),
  ),
});
