import {
  ChatFileAttachment,
  EnvironmentId,
  IssueTrackerKind,
  PreviewSessionSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ClosedView, WithoutId } from "./closedViews.ts";
import { DeviceTabTarget, deviceTabId } from "../device/deviceTarget.ts";
import { type PanelSurface, pullRequestTab } from "./panelSurface.ts";

// apps/web's right-panel surfaces and closed views as its zustand stores save them, read so
// that a user moving over from apps/web on the same origin keeps their tabs.

const OptionalString = Schema.optional(Schema.String);

const AppsWebSurface = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals(["diff", "files", "pull-requests", "subagents"]),
  }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal("preview"),
    resourceId: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal("device"),
    title: OptionalString,
    target: Schema.optional(DeviceTabTarget),
  }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal("file"),
    relativePath: Schema.String,
    revealLine: Schema.optional(Schema.NullOr(Schema.Number)),
    attachment: Schema.optional(ChatFileAttachment),
  }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal("pull-request"),
    projectId: ProjectId,
    host: OptionalString,
    repository: Schema.String,
    number: Schema.Int.check(Schema.isGreaterThan(0)),
    environmentId: OptionalString,
  }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal("issue"),
    projectId: ProjectId,
    tracker: IssueTrackerKind,
    host: OptionalString,
    scope: Schema.String,
    key: Schema.String,
    environmentId: OptionalString,
    url: OptionalString,
  }),
  // Builds before subagents opened in the panel saved a side chat as `side-chat`.
  Schema.Struct({ kind: Schema.Literals(["thread", "side-chat"]), threadId: ThreadId }),
  Schema.Struct({
    kind: Schema.Literal("linked-thread"),
    viaEnvironmentId: EnvironmentId,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    label: Schema.String,
    title: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);
type AppsWebSurface = typeof AppsWebSurface.Type;
const decodeSurface = Schema.decodeUnknownOption(AppsWebSurface);

const nonEmpty = (value: string) => value.length > 0;

/** DiffView's issue tab path: `projectId\ntracker\nhost\nscope\nkey`, then any `\nurl`. */
const issuePath = (issue: {
  readonly projectId: string;
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}) => [issue.projectId, issue.tracker, issue.host, issue.scope, issue.key].join("\n");

const toSurface = (surface: AppsWebSurface): PanelSurface | null => {
  const blank = { path: "", revealLine: 0 };
  switch (surface.kind) {
    case "diff":
    case "files":
      return { ...blank, id: surface.kind, kind: surface.kind };
    case "pull-requests":
      // apps/web's thread "Linked items" list.
      return { ...blank, id: "linked-items", kind: "linked-items" };
    case "subagents":
      return { ...blank, id: "subagents", kind: "subagents" };
    case "preview":
      return surface.resourceId === null || surface.resourceId === ""
        ? { ...blank, id: "browser:new", kind: "browser-new" }
        : {
            id: `browser:${surface.resourceId}`,
            kind: "preview",
            path: surface.resourceId,
            revealLine: 0,
          };
    case "device":
      return {
        ...blank,
        id: surface.target === undefined ? "device" : deviceTabId(surface.target),
        kind: "device",
        ...(surface.title === undefined ? {} : { title: surface.title }),
        ...(surface.target === undefined ? {} : { device: surface.target }),
      };
    case "file": {
      const revealLine = Math.max(0, Math.trunc(surface.revealLine ?? 0)) || 0;
      if (surface.attachment !== undefined) {
        const { attachment } = surface;
        return {
          id: `attachment:${attachment.id}`,
          kind: "file",
          path: attachment.name,
          revealLine: 0,
          attachment: {
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          },
        };
      }
      return nonEmpty(surface.relativePath)
        ? {
            id: `file:${surface.relativePath}`,
            kind: "file",
            path: surface.relativePath,
            revealLine,
          }
        : null;
    }
    case "pull-request":
      return pullRequestTab(
        {
          host: (surface.host ?? "").toLowerCase(),
          repository: surface.repository,
          number: surface.number,
          projectId: surface.projectId,
        },
        null,
      );
    case "issue": {
      const path = issuePath({ ...surface, host: (surface.host ?? "").toLowerCase() });
      return {
        id: `issue:${path}`,
        kind: "issue",
        path: surface.url ? `${path}\n${surface.url}` : path,
        revealLine: 0,
      };
    }
    case "thread":
    case "side-chat":
      return nonEmpty(surface.threadId)
        ? {
            id: `thread:${surface.threadId}`,
            kind: "thread",
            path: surface.threadId,
            revealLine: 0,
          }
        : null;
    case "linked-thread":
      return [surface.viaEnvironmentId, surface.environmentId, surface.threadId].every(nonEmpty)
        ? {
            id: `linked-thread:${encodeURIComponent(surface.viaEnvironmentId)}:${encodeURIComponent(surface.environmentId)}:${encodeURIComponent(surface.threadId)}`,
            kind: "linked-thread",
            path: surface.threadId,
            revealLine: 0,
            viaEnvironmentId: surface.viaEnvironmentId,
            environmentId: surface.environmentId,
            label: surface.label,
            title: surface.title === undefined || surface.title === "" ? null : surface.title,
          }
        : null;
  }
};

/** A zustand `persist` file: `{ state, version }`. */
const PersistedFile = Schema.fromJsonString(
  Schema.Struct({ state: Schema.Record(Schema.String, Schema.Unknown) }),
);
const decodePersistedFile = Schema.decodeUnknownOption(PersistedFile);

/** The `state` of an apps/web zustand store as saved under its key, or null. */
export const appsWebPersistedState = (
  raw: string | null,
): Readonly<Record<string, unknown>> | null =>
  raw === null
    ? null
    : Option.match(decodePersistedFile(raw), { onNone: () => null, onSome: (file) => file.state });

export const APPS_WEB_CLOSED_VIEWS_KEY = "t3code:closed-views:v2";

const ThreadRef = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
const AppsWebClosedView = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("panel-tab"),
    threadRef: ThreadRef,
    surface: Schema.Unknown,
  }),
  Schema.Struct({
    kind: Schema.Literal("browser"),
    threadRef: ThreadRef,
    snapshot: PreviewSessionSnapshot,
  }),
]);
const decodeClosedView = Schema.decodeUnknownOption(AppsWebClosedView);

// apps/web's PULL_REQUESTS_PANEL_REF and ISSUES_PANEL_REF: the global pages' shared panels.
const isPullRequestsPage = (ref: typeof ThreadRef.Type) =>
  ref.environmentId === "pull-requests-panel" && ref.threadId === "pull-requests-panel";
const isIssuesPage = (ref: typeof ThreadRef.Type) =>
  ref.environmentId === "issues-panel" && ref.threadId === "issues-panel";

const environmentOf = (value: string | undefined) =>
  value === undefined || value === "" ? null : EnvironmentId.make(value);

const closedViewFrom = (raw: unknown): WithoutId<ClosedView> | null =>
  Option.match(decodeClosedView(raw), {
    onNone: () => null,
    onSome: (entry): WithoutId<ClosedView> | null => {
      // A new-thread draft's panel is keyed by the thread the draft becomes.
      const owner = { _tag: "Thread" as const, ...entry.threadRef };
      if (entry.kind === "browser") return { _tag: "Browser", owner, snapshot: entry.snapshot };
      const surface = Option.getOrNull(decodeSurface(entry.surface));
      if (surface === null) return null;
      if (isPullRequestsPage(entry.threadRef) || isIssuesPage(entry.threadRef)) {
        // The pages list every environment's items, so a tab there names its environment.
        if (surface.kind === "pull-request") {
          const environmentId = environmentOf(surface.environmentId);
          return environmentId === null
            ? null
            : {
                _tag: "PullRequestTab",
                ref: {
                  environmentId,
                  projectId: surface.projectId,
                  host: (surface.host ?? "").toLowerCase(),
                  repository: surface.repository,
                  number: surface.number,
                },
              };
        }
        if (surface.kind === "issue") {
          const environmentId = environmentOf(surface.environmentId);
          return environmentId === null
            ? null
            : {
                _tag: "IssueTab",
                ref: {
                  environmentId,
                  projectId: surface.projectId,
                  tracker: surface.tracker,
                  host: (surface.host ?? "").toLowerCase(),
                  scope: surface.scope,
                  key: surface.key,
                },
              };
        }
        return null;
      }
      const tab = toSurface(surface);
      return tab === null ? null : { _tag: "PanelTab", owner, surface: tab };
    },
  });

/**
 * apps/web's closed views, newest first, as this app's: its panel tabs, browser tabs and the
 * pull requests and issues its pages had open. An entry this app has no tab for is dropped.
 */
export const closedViewsFromAppsWeb = (
  state: Readonly<Record<string, unknown>> | null,
): ReadonlyArray<WithoutId<ClosedView>> => {
  const entries = state?.entries;
  return Array.isArray(entries)
    ? entries.flatMap((entry) => {
        const view = closedViewFrom(entry);
        return view === null ? [] : [view];
      })
    : [];
};

export const APPS_WEB_RIGHT_PANEL_KEY = "t3code:right-panel-state:v2";

const terminalTab: PanelSurface = { id: "terminal", kind: "terminal", path: "", revealLine: 0 };

const AppsWebThreadPanel = Schema.Struct({
  surfaces: Schema.Array(Schema.Unknown),
  activeSurfaceId: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeThreadPanels = Schema.decodeUnknownOption(
  Schema.Struct({ byThreadKey: Schema.Record(Schema.String, Schema.Unknown) }),
);
const decodeThreadPanel = Schema.decodeUnknownOption(AppsWebThreadPanel);
const decodeTabHead = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String, kind: Schema.String }),
);

/**
 * apps/web's right-panel tabs for the thread `threadKey` (its scoped key), as this app's panel
 * saves them, or null when apps/web kept none. A panel terminal becomes this panel's Terminal tab.
 */
export const panelTabsFromAppsWeb = (
  state: Readonly<Record<string, unknown>> | null,
  threadKey: string,
): { readonly surfaces: ReadonlyArray<PanelSurface>; readonly activeId: string } | null => {
  const thread = decodeThreadPanels(state).pipe(
    Option.flatMap(({ byThreadKey }) => decodeThreadPanel(byThreadKey[threadKey])),
    Option.getOrNull,
  );
  if (thread === null) return null;
  const surfaces: Array<PanelSurface> = [];
  let activeId = "";
  for (const entry of thread.surfaces) {
    const head = Option.getOrNull(decodeTabHead(entry));
    const surface =
      head?.kind === "terminal"
        ? terminalTab
        : Option.match(decodeSurface(entry), { onNone: () => null, onSome: toSurface });
    if (surface === null) continue;
    const active = head !== null && head.id === thread.activeSurfaceId;
    if (active) activeId = surface.id;
    const index = surfaces.findIndex((tab) => tab.id === surface.id);
    if (index === -1) surfaces.push(surface);
    else if (active) surfaces[index] = surface;
  }
  return surfaces.length === 0 ? null : { surfaces, activeId };
};
