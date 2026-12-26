import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { DeviceTabTarget } from "../device/deviceTarget.ts";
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
      "subagents",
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
    /** The device a device tab shows (`device:<host>:<device>`); the picking tab has none. */
    device: Schema.optional(DeviceTabTarget),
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

/** A pull request tab's path: `host\nrepository\nnumber[\nprojectId]`. */
export const pullRequestPath = (link: {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly projectId?: string | undefined;
}) =>
  `${link.host}\n${link.repository}\n${link.number}${link.projectId === undefined ? "" : `\n${link.projectId}`}`;

/**
 * A pull request's own tab, with apps/web's pullRequestSurfaceId (a thread panel's pull request
 * takes the thread's environment, so the id leaves it out).
 */
export const pullRequestTab = (
  link: {
    readonly host: string;
    readonly repository: string;
    readonly number: number;
    readonly projectId?: string | undefined;
  },
  threadProjectId: string | null,
): PanelSurface => {
  const projectId = link.projectId ?? threadProjectId ?? "";
  const host = link.host.length === 0 ? "" : `${encodeURIComponent(link.host.toLowerCase())}:`;
  return {
    id: `pull-request:${encodeURIComponent(projectId)}:${host}${encodeURIComponent(link.repository)}:${link.number}`,
    kind: "pull-request",
    path: pullRequestPath(link),
    revealLine: 0,
  };
};
