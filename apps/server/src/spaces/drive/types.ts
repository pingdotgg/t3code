import type {
  SpaceAssetId,
  SpaceBlockId,
  SpaceDriveAccountId,
  SpaceDriveConflictId,
  SpaceDriveDeletionGuard,
  SpaceDriveFileId,
  SpaceDrivePauseReason,
  SpacePageId,
} from "@t2code/contracts/spaces";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

// Both sides are projected to DriveElement. Content with no element (databases, sub-pages, code,
// media, images and dividers added in Spaces, unknown Doc elements) is in neither projection,
// so no operation may touch it.

export interface DriveRun {
  /** A line break inside a paragraph is "\n" here and U+000B in a Doc. */
  readonly text: string;
  readonly bold?: true;
  readonly italic?: true;
  readonly strike?: true;
  readonly link?: string;
}

export type DriveElement =
  | { readonly kind: "paragraph"; readonly runs: ReadonlyArray<DriveRun> }
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3; readonly runs: ReadonlyArray<DriveRun> }
  | {
      readonly kind: "bulleted_item" | "numbered_item";
      /** List nesting, from 0. */
      readonly depth: number;
      readonly runs: ReadonlyArray<DriveRun>;
    }
  | {
      readonly kind: "todo_item";
      readonly depth: number;
      readonly checked: boolean;
      readonly runs: ReadonlyArray<DriveRun>;
    }
  | {
      readonly kind: "table";
      readonly headerRow: boolean;
      /** rows, then cells, then runs. */
      readonly rows: ReadonlyArray<ReadonlyArray<ReadonlyArray<DriveRun>>>;
    }
  /** The Docs API cannot insert a rule, so a divider added in Spaces stays local. */
  | { readonly kind: "divider" }
  /** Doc to page only. `objectId` is the Doc's inline object id. */
  | { readonly kind: "image"; readonly objectId: string };

export interface DrivePageElement {
  readonly blockId: SpaceBlockId;
  readonly element: DriveElement;
  /**
   * Nested under a list item since the last sync, so the page cannot send it. `element` is the
   * base's: the line keeps its place, and is left alone while the Doc keeps it as it was.
   */
  readonly held?: true;
}

export interface DriveRange {
  readonly startIndex: number;
  readonly endIndex: number;
}

export interface DriveDocElement extends DriveRange {
  readonly element: DriveElement;
  /** Rewriting it would destroy content the model lacks (chips, footnotes, suggestions). */
  readonly locked: boolean;
  /**
   * The page cannot hold it: a table with merged cells or pictures, or one block too large. It
   * only keeps its page block matched; neither side is changed while it stays this way.
   */
  readonly opaque?: true;
  /** A blank line with no paragraph after it, which Docs may require; skipped unless claimed. */
  readonly filler?: true;
  /** Table cell content ranges, rows then cells. */
  readonly cells?: ReadonlyArray<ReadonlyArray<DriveRange>>;
}

// Change detection is hash(side) against the base hash. The hash leaves out what Google cannot
// round trip: todo `checked` and table `headerRow`; an update from the Doc keeps the page's value.
// Doc paragraphs have no stable id: they match the base by order and content, blocks by id.
export interface DriveBaseEntry {
  readonly blockId: SpaceBlockId;
  readonly element: DriveElement;
  readonly hash: string;
  /** One side holds this list item here, deeper than `element`, which the other cannot follow. */
  readonly deeper?: number;
  /** The page asset holding an image element. */
  readonly assetId?: SpaceAssetId;
  /** Conflicted and no longer in the Doc: only the same content coming back is this block. */
  readonly gone?: true;
  /** The Doc holds it in a form the page cannot, so neither side is synced until that ends. */
  readonly opaque?: true;
}

// The merge is pure: unchanged sides give no ops. A crash can leave one side written and the base
// old, so equal content on both sides (even a new block and a new Doc element) rebases without a
// write. The base advances only after every write is confirmed, in one `commitCycle`.
export interface DriveMergeInput {
  readonly base: ReadonlyArray<DriveBaseEntry>;
  readonly page: ReadonlyArray<DrivePageElement>;
  readonly doc: ReadonlyArray<DriveDocElement>;
  /** Image objects anywhere in the Doc, also on a line that is not read as an image. */
  readonly heldImages?: ReadonlySet<string>;
  /** Ids for blocks new from the Doc; injected so the merge stays pure. */
  readonly newBlockId: () => SpaceBlockId;
  /** Set once after the user confirmed what the guard stopped. */
  readonly allowMassDeletion: boolean;
}

export type DrivePageOp =
  | {
      readonly kind: "insert";
      readonly blockId: SpaceBlockId;
      /** The synced block it follows; null is the start of the page. */
      readonly afterBlockId: SpaceBlockId | null;
      readonly element: DriveElement;
    }
  | { readonly kind: "update"; readonly blockId: SpaceBlockId; readonly element: DriveElement }
  | { readonly kind: "delete"; readonly blockId: SpaceBlockId };

// `docOps` apply in array order in one batch: highest index first, inserts sharing an index in
// reverse final order; never delete the last newline. An update writes only what differs from
// `target.element`, so heading 4-6 and title styles survive. A locked element is never written:
// a page change to it is a conflict.
export type DriveDocOp =
  | {
      readonly kind: "insert";
      readonly index: number;
      readonly element: DriveElement;
      /** The Doc element this moves, whose named style the page may not be able to say. */
      readonly moved?: DriveDocElement;
    }
  | { readonly kind: "update"; readonly target: DriveDocElement; readonly element: DriveElement }
  | { readonly kind: "delete"; readonly target: DriveDocElement };

// A conflicted block gets no ops and keeps its old base entry, so each cycle finds it again.
// Resolving rewrites that entry to the losing version and lets a normal cycle write.
export interface DriveConflict {
  /** Derived from page, block and both versions, so it is stable until either side changes. */
  readonly conflictId: SpaceDriveConflictId;
  readonly blockId: SpaceBlockId;
  /** Null when that side deleted the block. */
  readonly spaces: DriveElement | null;
  readonly google: DriveElement | null;
  /** False when the Doc element cannot be written, so a Spaces choice would come straight back. */
  readonly canKeepSpaces: boolean;
}

// Page ops go through the revision-checked service path as actor { kind: "agent",
// label: "Google Drive" }. A tripped guard yields no ops and leaves the base.
export interface DriveMergeResult {
  readonly pageOps: ReadonlyArray<DrivePageOp>;
  readonly docOps: ReadonlyArray<DriveDocOp>;
  /** Every open conflict; replaces the stored set. */
  readonly conflicts: ReadonlyArray<DriveConflict>;
  /** Set when a side would lose more than half of its synced blocks. */
  readonly guard: SpaceDriveDeletionGuard | null;
  readonly nextBase: ReadonlyArray<DriveBaseEntry>;
  /** The base once `docOps` land and no `pageOps` do. */
  readonly docBase: ReadonlyArray<DriveBaseEntry>;
}

// Docs API `documents.get` JSON, read with the default inline suggestions so indices match writes.

export interface GoogleTextStyle {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strikethrough?: boolean;
  readonly link?: { readonly url?: string };
}

export interface GoogleParagraphElement {
  readonly startIndex?: number;
  readonly endIndex?: number;
  readonly textRun?: {
    readonly content?: string;
    readonly textStyle?: GoogleTextStyle;
    readonly suggestedInsertionIds?: ReadonlyArray<string>;
    readonly suggestedDeletionIds?: ReadonlyArray<string>;
  };
  readonly inlineObjectElement?: {
    readonly inlineObjectId?: string;
    readonly suggestedInsertionIds?: ReadonlyArray<string>;
  };
  readonly horizontalRule?: { readonly suggestedInsertionIds?: ReadonlyArray<string> };
  readonly person?: {
    readonly personProperties?: { readonly name?: string; readonly email?: string };
  };
  readonly dateElement?: { readonly dateElementProperties?: { readonly displayText?: string } };
  readonly richLink?: {
    readonly richLinkProperties?: { readonly title?: string; readonly uri?: string };
  };
  /** Other element kinds are kept by name, so their paragraph can be locked. */
  readonly [key: string]: unknown;
}

export interface GoogleStructuralElement {
  readonly startIndex?: number;
  readonly endIndex?: number;
  readonly paragraph?: {
    readonly elements?: ReadonlyArray<GoogleParagraphElement>;
    readonly paragraphStyle?: { readonly namedStyleType?: string };
    readonly bullet?: { readonly listId?: string; readonly nestingLevel?: number };
    readonly positionedObjectIds?: ReadonlyArray<string>;
  };
  readonly table?: {
    readonly suggestedInsertionIds?: ReadonlyArray<string>;
    readonly tableRows?: ReadonlyArray<{
      readonly suggestedInsertionIds?: ReadonlyArray<string>;
      readonly tableCells?: ReadonlyArray<{
        readonly suggestedInsertionIds?: ReadonlyArray<string>;
        readonly startIndex?: number;
        readonly endIndex?: number;
        readonly content?: ReadonlyArray<GoogleStructuralElement>;
        readonly tableCellStyle?: { readonly rowSpan?: number; readonly columnSpan?: number };
      }>;
    }>;
  };
  readonly [key: string]: unknown;
}

export interface GoogleDocument {
  readonly documentId: string;
  readonly revisionId: string;
  readonly title: string;
  /** The tab `body` came from; writes must name it. */
  readonly tabId?: string;
  readonly body: { readonly content: ReadonlyArray<GoogleStructuralElement> };
  /** By name; a sync write adds one, which is how it is later known to have landed. */
  readonly namedRanges?: { readonly [name: string]: unknown };
  readonly lists?: {
    readonly [listId: string]: {
      readonly listProperties?: {
        readonly nestingLevels?: ReadonlyArray<{
          readonly glyphType?: string;
          readonly glyphSymbol?: string;
        }>;
      };
    };
  };
  readonly inlineObjects?: {
    readonly [objectId: string]: {
      readonly inlineObjectProperties?: {
        readonly embeddedObject?: {
          readonly imageProperties?: { readonly contentUri?: string };
        };
      };
    };
  };
}

// Tokens, codes and secrets travel as Redacted and appear in no error, log or span.
export class GoogleApiError extends Schema.TaggedError<GoogleApiError>()("GoogleApiError", {
  operation: Schema.String,
  /** `invalid_grant` needs a reconnect; `revision_mismatch` needs a re-read and re-merge. */
  reason: Schema.Literals([
    "invalid_client",
    "invalid_grant",
    "unauthorized",
    "forbidden",
    "api_disabled",
    "not_found",
    "revision_mismatch",
    "rate_limited",
    "too_large",
    "unavailable",
    "invalid_response",
  ]),
  status: Schema.optionalKey(Schema.Number),
  retryAfterMs: Schema.optionalKey(Schema.Number),
}) {
  override get message(): string {
    return `Google request ${this.operation} failed: ${this.reason}.`;
  }
}

export interface GoogleAppCredentials {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
}

export interface GoogleAccessToken {
  readonly accessToken: Redacted.Redacted<string>;
  readonly expiresInSeconds: number;
}

export interface GoogleFile {
  readonly id: SpaceDriveFileId;
  readonly name: string;
  readonly mimeType: string;
  readonly size?: number;
  readonly trashed: boolean;
  readonly webViewLink?: string;
}

export interface GoogleChanges {
  readonly changes: ReadonlyArray<{
    readonly fileId: SpaceDriveFileId;
    /** Deleted or access lost. */
    readonly removed: boolean;
    readonly file?: GoogleFile;
  }>;
  /** Exactly one of these is set. */
  readonly nextPageToken?: string;
  readonly newStartPageToken?: string;
}

export interface GoogleDownload {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

type Token = Redacted.Redacted<string>;
type Call<A> = Effect.Effect<A, GoogleApiError>;

export class GoogleDriveClient extends Context.Service<
  GoogleDriveClient,
  {
    readonly exchangeCode: (
      input: GoogleAppCredentials & {
        readonly code: Redacted.Redacted<string>;
        readonly codeVerifier: Redacted.Redacted<string>;
        readonly redirectUri: string;
      },
    ) => Call<GoogleAccessToken & { readonly refreshToken: Token; readonly scope: string }>;
    readonly refresh: (
      input: GoogleAppCredentials & { readonly refreshToken: Token },
    ) => Call<GoogleAccessToken>;
    readonly revoke: (token: Token) => Call<void>;
    readonly about: (
      accessToken: Token,
    ) => Call<{ readonly accountId: SpaceDriveAccountId; readonly label: string }>;
    readonly fileMetadata: (accessToken: Token, fileId: SpaceDriveFileId) => Call<GoogleFile>;
    readonly changesStartToken: (accessToken: Token) => Call<string>;
    readonly changes: (accessToken: Token, pageToken: string) => Call<GoogleChanges>;
    /** One tab of the Doc: `tabId`, or the first. */
    readonly getDocument: (
      accessToken: Token,
      fileId: SpaceDriveFileId,
      tabId?: string,
    ) => Call<GoogleDocument>;
    readonly batchUpdate: (
      accessToken: Token,
      input: {
        readonly fileId: SpaceDriveFileId;
        readonly requests: ReadonlyArray<Schema.Json>;
        readonly requiredRevisionId: string;
        readonly tabId?: string;
      },
    ) => Call<{ readonly revisionId: string }>;
    readonly downloadFile: (
      accessToken: Token,
      input: { readonly fileId: SpaceDriveFileId; readonly maxBytes: number },
    ) => Call<GoogleDownload>;
    /** A Doc image `contentUri`, only from Google's content hosts. */
    readonly downloadImage: (
      accessToken: Token,
      input: { readonly contentUri: string; readonly maxBytes: number },
    ) => Call<GoogleDownload>;
  }
>()("t2/spaces/drive/types/GoogleDriveClient") {}

export class DriveStoreError extends Schema.TaggedError<DriveStoreError>()("DriveStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Google Drive storage ${this.operation} failed.`;
  }
}

export interface DriveStoredAccount {
  readonly accountId: SpaceDriveAccountId;
  readonly label: string;
  readonly needsReconnect: boolean;
  readonly changesPageToken: string | null;
}

export interface DriveStoredLink {
  readonly pageId: SpacePageId;
  readonly accountId: SpaceDriveAccountId;
  readonly fileId: SpaceDriveFileId;
  readonly webViewUrl: string;
  readonly revisionId: string | null;
  /** The Doc tab the page mirrors, so reordering tabs cannot swap its content. */
  readonly tabId?: string;
  /** Null while sync runs. Syncing, conflict and reconnect are derived, not stored. */
  readonly pauseReason: SpaceDrivePauseReason | null;
  readonly guard: SpaceDriveDeletionGuard | null;
  readonly lastSyncedAt: string | null;
  /** Image blocks a cycle set out to add; only a commit clears them. */
  readonly pendingImages?: ReadonlyArray<DrivePendingImage>;
}

/** A Doc write sent and not yet committed, with the base it leads to. */
export interface DrivePendingBase {
  /** The named range the write adds, which the Doc has only if it landed. */
  readonly marker: string;
  readonly base: ReadonlyArray<DriveBaseEntry>;
}

export interface DrivePendingImage {
  readonly blockId: SpaceBlockId;
  readonly objectId: string;
}

type Stored<A> = Effect.Effect<A, DriveStoreError>;

export class DriveStore extends Context.Service<
  DriveStore,
  {
    readonly listAccounts: Stored<ReadonlyArray<DriveStoredAccount>>;
    /** Inserts, or replaces the row with the same `accountId`. */
    readonly saveAccount: (account: DriveStoredAccount) => Stored<void>;
    /** These two change only a row that exists, so they cannot undo a disconnect. */
    readonly setNeedsReconnect: (accountId: SpaceDriveAccountId) => Stored<void>;
    readonly setChangesToken: (accountId: SpaceDriveAccountId, token: string) => Stored<void>;
    /** Keeps the account's links. */
    readonly removeAccount: (accountId: SpaceDriveAccountId) => Stored<void>;
    readonly listLinks: Stored<ReadonlyArray<DriveStoredLink>>;
    readonly getLink: (pageId: SpacePageId) => Stored<DriveStoredLink | null>;
    readonly findLinkByFile: (fileId: SpaceDriveFileId) => Stored<DriveStoredLink | null>;
    readonly createLink: (
      link: DriveStoredLink,
      base: ReadonlyArray<DriveBaseEntry>,
    ) => Stored<void>;
    readonly setPause: (
      pageId: SpacePageId,
      pause: {
        readonly reason: SpaceDrivePauseReason | null;
        readonly guard: SpaceDriveDeletionGuard | null;
      },
    ) => Stored<void>;
    readonly setPendingImages: (
      pageId: SpacePageId,
      images: ReadonlyArray<DrivePendingImage>,
    ) => Stored<void>;
    readonly getPendingBase: (pageId: SpacePageId) => Stored<DrivePendingBase | null>;
    readonly setPendingBase: (
      pageId: SpacePageId,
      pending: DrivePendingBase | null,
    ) => Stored<void>;
    /** Replaces the base of a pending write found to have landed, and clears it. */
    readonly saveBase: (pageId: SpacePageId, base: ReadonlyArray<DriveBaseEntry>) => Stored<void>;
    /** Removes the link with its base and conflicts; the page and the Doc stay. */
    readonly deleteLink: (pageId: SpacePageId) => Stored<void>;
    readonly getBase: (pageId: SpacePageId) => Stored<ReadonlyArray<DriveBaseEntry>>;
    /** Atomically replaces base and conflicts and records the synced revision. */
    readonly commitCycle: (input: {
      readonly pageId: SpacePageId;
      readonly base: ReadonlyArray<DriveBaseEntry>;
      readonly conflicts: ReadonlyArray<DriveConflict>;
      readonly revisionId: string;
      readonly syncedAt: string;
    }) => Stored<void>;
    readonly listConflicts: (pageId: SpacePageId) => Stored<ReadonlyArray<DriveConflict>>;
    /** Atomically drops the conflict and writes its block's new base; null removes the entry. */
    readonly resolveConflict: (input: {
      readonly pageId: SpacePageId;
      readonly conflictId: SpaceDriveConflictId;
      readonly blockId: SpaceBlockId;
      readonly base: DriveBaseEntry | null;
    }) => Stored<void>;
  }
>()("t2/spaces/drive/types/DriveStore") {}
