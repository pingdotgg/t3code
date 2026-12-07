import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { DetailTab } from "../pullRequest/pullRequestRef.ts";
import { AttachmentTarget } from "./panelRequest.ts";

/** A right-panel tab as DiffView keeps and saves it. */
export const PanelSurface = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals([
      "diff",
      "files",
      "file",
      "terminal",
      "preview",
      "browser-new",
      "device",
      "linked-items",
      "pull-request",
      "issue",
    ]),
    /**
     * A file's path, a preview's server tab id, a pull request tab's
     * `host\nrepository\nnumber[\nprojectId]` (empty for the branch's own pull request), or an
     * issue tab's `projectId\ntracker\nhost\nscope\nkey`.
     */
    path: Schema.String,
    revealLine: Schema.Number,
    /** A device tab's name, as the user renamed it. */
    title: Schema.optional(Schema.String),
    /** A file tab showing a sent attachment rather than a workspace file; `path` is its name. */
    attachment: Schema.optional(AttachmentTarget),
    /** A file tab opened by browsing: the next file browsed to replaces it until it is kept. */
    tabMode: Schema.optional(Schema.Literal("preview")),
    /** A pull request tab's own tab, which the panel reopens on, as apps/web's detailTab. */
    detailTab: Schema.optional(DetailTab),
  }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal("thread"),
    /** The side chat's thread id, persisted with the panel's tabs. */
    path: ThreadId,
    revealLine: Schema.Number,
  }),
  /** apps/web's linked-thread surface: a linked environment's thread, read-only. */
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal("linked-thread"),
    /** The thread's id on its own environment. */
    path: ThreadId,
    revealLine: Schema.Number,
    viaEnvironmentId: EnvironmentId,
    environmentId: EnvironmentId,
    label: Schema.String,
    title: Schema.NullOr(Schema.String),
  }),
]);
export type PanelSurface = typeof PanelSurface.Type;
