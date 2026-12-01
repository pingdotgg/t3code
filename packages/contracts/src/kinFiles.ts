import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthKinChatScope, EnvironmentAuthorizationError } from "./auth.ts";
import {
  IsoDateTime,
  KinText,
  KinTrimmedText,
  NonNegativeInt,
  PositiveInt,
} from "./baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "./chatAttachment.ts";
import {
  KinAgentId,
  KinAttachment,
  KinChatError,
  KinChatId,
  KinFileId,
  KinLabelText,
  KinMessageFileChip,
  KinOrgId,
  KinPersonId,
} from "./kinChat.ts";
import { KinRecordKey } from "./kinWork.ts";

/**
 * Files: the company's folder tree. Real files on Kin's computer are the truth; the host's index
 * gives each item a stable id, who may open it, what points at it, and its history. Clients never
 * see a path on disk: they call by id and open bytes through the asset route, checked per viewer.
 */

/** Who may open a folder or a file: its folder's whole team, or the owners alone. */
export const KinFileAudience = Schema.Literals(["team", "owners"]);
export type KinFileAudience = typeof KinFileAudience.Type;

export const KinFileKind = Schema.Literals(["folder", "file"]);
export type KinFileKind = typeof KinFileKind.Type;

/** One name in Files: a single line, never a path. The host checks the rest. */
export const KinFileName = KinLabelText.check(Schema.isMaxLength(255));
export type KinFileName = typeof KinFileName.Type;

/** Who made a change: a person, an agent for the person its turn was for, or Kin itself. */
export const KinFileBy = Schema.Union([
  Schema.TaggedStruct("person", {
    personId: KinPersonId,
    /** Through one of the person's coding-agent keys, not their own hand. */
    codingAgent: Schema.optional(KinText),
  }),
  Schema.TaggedStruct("agent", { agentId: KinAgentId, for: Schema.optional(KinPersonId) }),
  Schema.TaggedStruct("system", {}),
]);
export type KinFileBy = typeof KinFileBy.Type;

/** A crumb of the path a person can walk back up. */
export const KinFileStep = Schema.Struct({ id: KinFileId, name: KinText });
export type KinFileStep = typeof KinFileStep.Type;

/** One folder or file as this viewer sees it. */
export const KinFileItem = Schema.Struct({
  id: KinFileId,
  kind: KinFileKind,
  /** Empty for the top of the tree. */
  name: KinText,
  parentId: Schema.NullOr(KinFileId),
  /** Who may open it now: the narrowest of its folders and its own label. */
  audience: KinFileAudience,
  /** Its own label is narrower than its folder's: the lock badge. */
  narrower: Schema.optional(Schema.Literal(true)),
  /** A folder Kin made and files into by role; a person may still rename or move it. */
  role: Schema.optional(KinTrimmedText),
  /** A Kin document: it opens in the doc reader, with its history. */
  doc: Schema.optional(Schema.Struct({ key: KinRecordKey })),
  bytes: Schema.optional(NonNegativeInt),
  mimeType: Schema.optional(KinTrimmedText),
  /** Came from outside the company, such as a mail attachment. */
  untrusted: Schema.optional(Schema.Literal(true)),
  changedAt: IsoDateTime,
  changedBy: KinFileBy,
  /** In Trash: who put it there and how many days it is kept. */
  trashed: Schema.optional(
    Schema.Struct({ at: IsoDateTime, by: KinFileBy, daysLeft: NonNegativeInt }),
  ),
});
export type KinFileItem = typeof KinFileItem.Type;

export const KIN_FILES_TRASH_DAYS = 30;
/** Where a file's bytes are fetched: `${KIN_FILES_ROUTE}/<org>/<file id>`, never a shared link. */
export const KIN_FILES_ROUTE = "/api/kin/files";

export const KinFilesListInput = Schema.Struct({
  orgId: KinOrgId,
  /** The folder to open; the top of the tree when absent. */
  folderId: Schema.optional(KinFileId),
  /** Trash, or the most recently changed files, instead of a folder. */
  view: Schema.optional(Schema.Literals(["trash", "recent"])),
});
export type KinFilesListInput = typeof KinFilesListInput.Type;
export const KinFilesListResult = Schema.Struct({
  /** The folder opened; absent for Trash and Recent. */
  folder: Schema.optional(KinFileItem),
  /** From the top down to the folder's parent. */
  path: Schema.Array(KinFileStep),
  items: Schema.Array(KinFileItem),
});
export type KinFilesListResult = typeof KinFilesListResult.Type;

/** By id, or by the path a person reads, such as `Clients/Harbourline/Brief.md`. */
export const KinFilesGetInput = Schema.Union([
  Schema.Struct({ orgId: KinOrgId, id: KinFileId }),
  Schema.Struct({ orgId: KinOrgId, path: KinText.check(Schema.isMaxLength(4096)) }),
]);
export type KinFilesGetInput = typeof KinFilesGetInput.Type;
export const KinFilesGetResult = Schema.Struct({
  item: KinFileItem,
  path: Schema.Array(KinFileStep),
  /**
   * Its bytes: `url` is a path on this host under KIN_FILES_ROUTE, fetched with the reader's own
   * session (cookie, or the device's token), checked on every fetch and always a download.
   */
  open: Schema.optional(
    Schema.Struct({
      url: KinTrimmedText,
      name: KinTrimmedText,
      mimeType: KinTrimmedText,
      bytes: NonNegativeInt,
    }),
  ),
});
export type KinFilesGetResult = typeof KinFilesGetResult.Type;

export const KinFilesSearchInput = Schema.Struct({
  orgId: KinOrgId,
  query: KinTrimmedText.check(Schema.isMaxLength(200)),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type KinFilesSearchInput = typeof KinFilesSearchInput.Type;
export const KinFilesSearchResult = Schema.Struct({
  hits: Schema.Array(Schema.Struct({ item: KinFileItem, path: Schema.Array(KinFileStep) })),
});
export type KinFilesSearchResult = typeof KinFilesSearchResult.Type;

export const KinFilesMakeFolderInput = Schema.Struct({
  orgId: KinOrgId,
  parentId: KinFileId,
  name: KinFileName,
});
export type KinFilesMakeFolderInput = typeof KinFilesMakeFolderInput.Type;

/** Uploads still pending from `attachments.createUploadUrl`; the host claims them into the folder. */
export const KinFilesUploadInput = Schema.Struct({
  orgId: KinOrgId,
  parentId: KinFileId,
  attachments: Schema.Array(KinAttachment).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
  ),
});
export type KinFilesUploadInput = typeof KinFilesUploadInput.Type;

/**
 * Moving or copying into a folder more people may open widens who sees the items. The host asks
 * first; the person then chooses to let them see it, or to keep each item's narrower label.
 */
export const KinFilesWhenWider = Schema.Literals(["widen", "keepNarrow"]);
export type KinFilesWhenWider = typeof KinFilesWhenWider.Type;

const ids = Schema.Array(KinFileId).check(Schema.isMinLength(1), Schema.isMaxLength(200));
/**
 * A widening plan the host made when it answered `wider`. The tap sends only its id: the host runs
 * the plan it stored, for the person it showed it to, once, before it expires, and only if nothing
 * in it changed; otherwise nothing changes and it answers `wider` with a new plan.
 */
export const KinFilePlanId = Schema.String.check(Schema.isPattern(/^fp-[0-9a-f-]{36}$/));
export type KinFilePlanId = typeof KinFilePlanId.Type;
const plan = Schema.optional(KinFilePlanId);
export const KinFilesMoveInput = Schema.Struct({
  orgId: KinOrgId,
  ids,
  toId: KinFileId,
  whenWider: Schema.optional(KinFilesWhenWider),
  /** With `widen`. */
  plan,
});
export type KinFilesMoveInput = typeof KinFilesMoveInput.Type;
export const KinFilesRenameInput = Schema.Struct({
  orgId: KinOrgId,
  id: KinFileId,
  name: KinFileName,
});
export type KinFilesRenameInput = typeof KinFilesRenameInput.Type;
export const KinFilesIdsInput = Schema.Struct({ orgId: KinOrgId, ids });
export type KinFilesIdsInput = typeof KinFilesIdsInput.Type;

/** What one tap changed, as one batch Undo reverses; `placed` says where a restore put each. */
export const KinFilesChanged = Schema.TaggedStruct("changed", {
  batchId: KinTrimmedText,
  items: Schema.Array(KinFileItem),
  placed: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: KinFileId,
        folder: KinFileStep,
        /** Its old folder is gone, so it went to the nearest one that is still there. */
        elsewhere: Schema.Boolean,
        /** Renamed, as its old name was taken there. */
        renamed: Schema.optional(KinTrimmedText),
      }),
    ),
  ),
});
export type KinFilesChanged = typeof KinFilesChanged.Type;
/** Nothing changed yet: these people would gain sight of the items, so the person chooses. */
export const KinFilesWider = Schema.TaggedStruct("wider", {
  gains: Schema.Array(Schema.Struct({ personId: KinPersonId, name: KinText })),
  /** The plan the person's tap confirms, by this id alone. */
  planId: KinFilePlanId,
});
export type KinFilesWider = typeof KinFilesWider.Type;
export const KinFilesChangeResult = Schema.Union([KinFilesChanged, KinFilesWider]);
export type KinFilesChangeResult = typeof KinFilesChangeResult.Type;

/** Empties Trash for good; `count` is the number the confirm named, and must still hold. */
export const KinFilesEmptyTrashInput = Schema.Struct({ orgId: KinOrgId, count: PositiveInt });
export type KinFilesEmptyTrashInput = typeof KinFilesEmptyTrashInput.Type;
export const KinFilesEmptyTrashResult = Schema.Struct({ removed: NonNegativeInt });
export type KinFilesEmptyTrashResult = typeof KinFilesEmptyTrashResult.Type;

export const KinFilesSetAudienceInput = Schema.Struct({
  orgId: KinOrgId,
  id: KinFileId,
  audience: KinFileAudience,
  plan,
});
export type KinFilesSetAudienceInput = typeof KinFilesSetAudienceInput.Type;
/** A file's own label: `owners` keeps it to the owners whatever its folder; `null` clears it. */
export const KinFilesLabelInput = Schema.Struct({
  orgId: KinOrgId,
  id: KinFileId,
  label: Schema.NullOr(Schema.Literal("owners")),
  plan,
});
export type KinFilesLabelInput = typeof KinFilesLabelInput.Type;

export const KinFilesUndoInput = Schema.Struct({
  orgId: KinOrgId,
  batchId: KinTrimmedText,
  plan,
});
export type KinFilesUndoInput = typeof KinFilesUndoInput.Type;

export const KinFileOp = Schema.Literals([
  "make",
  "write",
  "move",
  "copy",
  "rename",
  "trash",
  "restore",
  "label",
  "purge",
]);
export type KinFileOp = typeof KinFileOp.Type;
/** One line of Activity: "Finance moved Brief.md to Clients › Harbourline · 14:02 · Undo". */
export const KinFileChange = Schema.Struct({
  /** This line's handle, and the cursor for the page after it; it carries no count. */
  id: KinTrimmedText,
  batchId: KinTrimmedText,
  at: IsoDateTime,
  by: KinFileBy,
  op: KinFileOp,
  item: Schema.Struct({ id: KinFileId, name: KinText, kind: KinFileKind }),
  /** The folders it left and went to, where this viewer may open them. */
  from: Schema.optional(KinFileStep),
  to: Schema.optional(KinFileStep),
  /** The batch was undone, by the batch named. */
  undoneBy: Schema.optional(KinTrimmedText),
  /** This viewer may undo the batch now. */
  undoable: Schema.optional(Schema.Literal(true)),
});
export type KinFileChange = typeof KinFileChange.Type;
export const KinFilesActivityInput = Schema.Struct({
  orgId: KinOrgId,
  /** Only changes to this folder's own items. */
  folderId: Schema.optional(KinFileId),
  who: Schema.optional(Schema.Literals(["everyone", "agents", "people"])),
  /** Older than the line with this id, for the next page. */
  before: Schema.optional(KinTrimmedText),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
});
export type KinFilesActivityInput = typeof KinFilesActivityInput.Type;
export const KinFilesActivityResult = Schema.Struct({ changes: Schema.Array(KinFileChange) });
export type KinFilesActivityResult = typeof KinFilesActivityResult.Type;

export const KinFilesSubscribeInput = Schema.Struct({ orgId: KinOrgId });
export type KinFilesSubscribeInput = typeof KinFilesSubscribeInput.Type;
/** What this viewer may see changed: read again. No data rides on it. */
export const KinFilesEvent = Schema.TaggedStruct("changed", { rev: NonNegativeInt });
export type KinFilesEvent = typeof KinFilesEvent.Type;

/** Files as a reader sees them: a Kin link opened, or the composer's chips before sending. */
export const KinFilesChipsInput = Schema.Struct({
  orgId: KinOrgId,
  ids: Schema.Array(KinFileId).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});
export type KinFilesChipsInput = typeof KinFilesChipsInput.Type;
export const KinFilesChipsResult = Schema.Struct({ chips: Schema.Array(KinMessageFileChip) });
export type KinFilesChipsResult = typeof KinFilesChipsResult.Type;

/** Before sending: who in the chat could not open each file, so the sender is warned first. */
export const KinFilesReachInput = Schema.Struct({
  orgId: KinOrgId,
  chatId: KinChatId,
  ids: Schema.Array(KinFileId).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
export type KinFilesReachInput = typeof KinFilesReachInput.Type;
export const KinFilesReachResult = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      id: KinFileId,
      cannotOpen: Schema.Array(Schema.Struct({ personId: KinPersonId, name: KinText })),
    }),
  ),
});
export type KinFilesReachResult = typeof KinFilesReachResult.Type;

/** Where Kin's index and the disk disagree, found by the sweep or this check. */
export const KinFilesProblem = Schema.Struct({
  id: Schema.optional(KinFileId),
  /** As a person reads it, from the top of the tree. */
  path: KinText,
  problem: Schema.Literals(["missing", "changed", "not_a_folder", "link", "unknown"]),
});
export type KinFilesProblem = typeof KinFilesProblem.Type;
export const KinFilesCheckInput = Schema.Struct({ orgId: KinOrgId });
export type KinFilesCheckInput = typeof KinFilesCheckInput.Type;
export const KinFilesCheckResult = Schema.Struct({
  checkedAt: IsoDateTime,
  problems: Schema.Array(KinFilesProblem),
});
export type KinFilesCheckResult = typeof KinFilesCheckResult.Type;

const KIN_FILES_WS_METHODS = {
  list: "kin.files.list",
  get: "kin.files.get",
  search: "kin.files.search",
  makeFolder: "kin.files.makeFolder",
  upload: "kin.files.upload",
  move: "kin.files.move",
  copy: "kin.files.copy",
  rename: "kin.files.rename",
  trash: "kin.files.trash",
  restore: "kin.files.restore",
  emptyTrash: "kin.files.emptyTrash",
  setAudience: "kin.files.setAudience",
  label: "kin.files.label",
  undo: "kin.files.undo",
  activity: "kin.files.activity",
  subscribe: "kin.files.subscribe",
  chips: "kin.files.chips",
  reach: "kin.files.reach",
  check: "kin.files.check",
} as const;

const error = Schema.Union([KinChatError, EnvironmentAuthorizationError]);
const change = { success: KinFilesChangeResult, error } as const;
export const KinFilesRpcs = [
  Rpc.make(KIN_FILES_WS_METHODS.list, {
    payload: KinFilesListInput,
    success: KinFilesListResult,
    error,
  }),
  Rpc.make(KIN_FILES_WS_METHODS.get, {
    payload: KinFilesGetInput,
    success: KinFilesGetResult,
    error,
  }),
  Rpc.make(KIN_FILES_WS_METHODS.search, {
    payload: KinFilesSearchInput,
    success: KinFilesSearchResult,
    error,
  }),
  Rpc.make(KIN_FILES_WS_METHODS.makeFolder, { payload: KinFilesMakeFolderInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.upload, { payload: KinFilesUploadInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.move, { payload: KinFilesMoveInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.copy, { payload: KinFilesMoveInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.rename, { payload: KinFilesRenameInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.trash, { payload: KinFilesIdsInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.restore, { payload: KinFilesIdsInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.emptyTrash, {
    payload: KinFilesEmptyTrashInput,
    success: KinFilesEmptyTrashResult,
    error,
  }),
  Rpc.make(KIN_FILES_WS_METHODS.setAudience, { payload: KinFilesSetAudienceInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.label, { payload: KinFilesLabelInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.undo, { payload: KinFilesUndoInput, ...change }),
  Rpc.make(KIN_FILES_WS_METHODS.activity, {
    payload: KinFilesActivityInput,
    success: KinFilesActivityResult,
    error,
  }),
  Rpc.make(KIN_FILES_WS_METHODS.subscribe, {
    payload: KinFilesSubscribeInput,
    success: KinFilesEvent,
    error,
    stream: true,
  }),
  Rpc.make(KIN_FILES_WS_METHODS.chips, {
    payload: KinFilesChipsInput,
    success: KinFilesChipsResult,
    error,
  }),
  Rpc.make(KIN_FILES_WS_METHODS.reach, {
    payload: KinFilesReachInput,
    success: KinFilesReachResult,
    error,
  }),
  Rpc.make(KIN_FILES_WS_METHODS.check, {
    payload: KinFilesCheckInput,
    success: KinFilesCheckResult,
    error,
  }),
] as const;

export const KIN_FILES_RPC_SCOPES = {
  [KIN_FILES_WS_METHODS.list]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.get]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.search]: AuthKinChatScope,
  // Each change below moves, copies or labels files the person may already open; none starts
  // agent work. Widening is the person's own choice on the move, never a default.
  [KIN_FILES_WS_METHODS.makeFolder]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.upload]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.move]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.copy]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.rename]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.trash]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.restore]: AuthKinChatScope,
  // Deletes for good: the owner level's own tap, as the host checks again.
  [KIN_FILES_WS_METHODS.emptyTrash]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.setAudience]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.label]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.undo]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.activity]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.subscribe]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.chips]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.reach]: AuthKinChatScope,
  [KIN_FILES_WS_METHODS.check]: AuthKinChatScope,
} as const;
