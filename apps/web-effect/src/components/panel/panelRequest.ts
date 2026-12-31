import * as UiSchema from "effect/ui/UiSchema";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as Schema from "effect/Schema";

import { DetailTab } from "../pullRequest/pullRequestRef.ts";
import { SurfaceKind } from "./SurfaceLauncher.ts";

/** A sent attachment, as the right panel's attachment tab shows it. */
export const AttachmentTarget = Schema.Struct({
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
});
export type AttachmentTarget = typeof AttachmentTarget.Type;

/**
 * A linked environment's thread, read through `viaEnvironmentId` (client-runtime's
 * `LinkedThreadTarget`): what the right panel's linked-thread tab shows.
 */
export const LinkedThreadTarget = Schema.Struct({
  /** The environment this client is connected to, which reads the thread over its link. */
  viaEnvironmentId: EnvironmentId,
  /** The linked environment the thread lives in. */
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** What to call the linked environment and the thread until the first page names them. */
  label: Schema.String,
  title: Schema.NullOr(Schema.String),
});
export type LinkedThreadTarget = typeof LinkedThreadTarget.Type;

/** What the thread asks of its right panel. */
export const PanelAsk = UiSchema.TaggedEnum({
  /** Open a file tab; a folder (or a trailing slash) opens the Files tab on it instead. */
  OpenFile: {
    path: Schema.String,
    line: Schema.Number,
    directory: Schema.optional(Schema.Boolean),
  },
  /** apps/web's chat diff link: the Diff tab, showing `path` in `scope`. */
  RevealDiff: { path: Schema.String, scope: Schema.String },
  /**
   * A followed commit link's lookup began: the panel notes what it shows, so a panel action
   * before `RevealCommit` with this token cancels it (apps/web markUserAction).
   */
  MarkLinkOpen: { token: Schema.String },
  /** apps/web selectCommit: the Diff tab on the commit, kept as its selection. */
  RevealCommit: { sha: Schema.String, token: Schema.String },
  /** apps/web's openAttachment: a sent file in its own tab. */
  OpenAttachment: { attachment: AttachmentTarget },
  OpenSideChat: { threadId: ThreadId },
  /** apps/web's openLinkedThread: a linked environment's thread, read-only in its own tab. */
  OpenLinkedThread: { target: LinkedThreadTarget },
  /**
   * apps/web's details-card Changes row: the Diff tab, on `checkout`'s changes when a row names
   * one. A null `repositoryPath` is the thread's folder, opened on the default scope.
   */
  OpenChanges: {
    checkout: Schema.optional(
      Schema.Struct({
        repositoryPath: Schema.NullOr(Schema.String),
        scope: Schema.Literals(["branch", "unstaged"]),
      }),
    ),
  },
  /** A surface as the "+" menu opens it, e.g. the panel opened on Linked items. */
  /**
   * `proactive`: the app offers it unasked, so it joins behind a side chat whose composer is in
   * front rather than taking the keyboard from it.
   */
  OpenSurface: { kind: SurfaceKind, proactive: Schema.optional(Schema.Boolean) },
  /**
   * apps/web's Lineage subagents button: the Subagents tab, or close the panel when it is already
   * in front, unless `show` (the app just opened the panel for it).
   */
  ToggleSubagents: { show: Schema.Boolean },
  /**
   * apps/web's preview.toggle: show the preview, or close the panel when it is already in front,
   * unless `show` (the app just opened the panel for it).
   */
  TogglePreview: { show: Schema.Boolean },
  /** apps/web's diff.toggle: the Diff tab, or close the panel when it is already in front. */
  ToggleDiff: { show: Schema.Boolean },
  /** apps/web's preview.find: Find on page in the preview tab in front. */
  FindInPreview: {},
  /** apps/web's palette "Copy …" row for the tab in front: what Cmd+Shift+C copies there. */
  CopyReference: {},
  /**
   * The user opened the panel: focus its tab in front, or the launcher. A panel restored on load
   * or by a thread switch is not asked, so focus stays put, as apps/web's userActionRevision.
   */
  Focus: {},
  /** A preview tab the thread opened or found, such as a file shown in the browser, in front. */
  ShowPreviewTab: { tabId: Schema.String },
  /** A link opened in the in-app browser (e.g. from the terminal): front its preview tab. */
  OpenPreviewTab: { tabId: Schema.String },
  /**
   * apps/web's openPullRequest: the pull request in its own tab. `projectId` names the project
   * that reads it when that is not the thread's own, such as one lent for a link on its host.
   */
  OpenPullRequest: {
    host: Schema.String,
    repository: Schema.String,
    number: Schema.Number,
    projectId: Schema.optional(ProjectId),
    /** The tab the pull request opens on, as apps/web's detailTab. */
    detailTab: Schema.optional(DetailTab),
    /** apps/web's revealUrl: the clicked link, whose comment, file or section the panel shows. */
    revealUrl: Schema.optional(Schema.String),
  },
  /** apps/web's openIssue: the issue in its own tab; `host` is empty for the tracker's default. */
  OpenIssue: {
    projectId: ProjectId,
    tracker: IssueTrackerKind,
    host: Schema.String,
    scope: Schema.String,
    key: Schema.String,
    /** The link it was opened from, which a failed load offers on the tracker. */
    url: Schema.optional(Schema.String),
  },
});
export type PanelAsk = typeof PanelAsk.Type;

/**
 * A pending ask. The panel acts once and emits `HandledRequest` with its `seq`, so the thread
 * clears it and a remounted panel finds nothing to repeat.
 */
export const PanelRequest = Schema.Struct({ seq: Schema.Number, ask: PanelAsk });
export type PanelRequest = typeof PanelRequest.Type;
