import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Command from "effect/ui/Command";
import * as UiAtom from "effect/ui/UiAtom";

import { mergeTabRecord } from "@t3tools/shared/tabRecordMerge";

import { storedAtom, storedAtomSnapshot } from "../../lib/storage.ts";
import { DeviceTabTarget, deviceTabId } from "../device/deviceTarget.ts";
import {
  type PanelSurface,
  PanelSurface as PanelSurfaceSchema,
  pullRequestTab,
} from "./panelSurface.ts";

// apps/web's right-panel store (`t3code:right-panel-state:v2`), which both apps read and write:
// each thread's panel by its scoped key, its tabs as apps/web's surfaces. Every write goes through
// `RightPanelChange`, which applies a change to the store as it is then, so two writers never
// overwrite each other.
const STORE_KEY = "t3code:right-panel-state:v2";
const STORE_VERSION = 17;

const StoredRecord = Schema.Record(Schema.String, Schema.Unknown);
type StoreFile = Readonly<Record<string, unknown>>;

const emptyStore = (): StoreFile => ({
  state: { byThreadKey: {}, threadPanelVisibilityByThreadKey: {} },
  version: STORE_VERSION,
});

const savedStoreAtom = storedAtom(STORE_KEY, StoredRecord, emptyStore);

/** The store as saved now, for code outside the component tree and its `reads`. */
export const rightPanelNow = storedAtomSnapshot(STORE_KEY, StoredRecord, emptyStore);

/**
 * `next` with the entries this tab left as they were taken from what other tabs saved since, as
 * apps/web's `createTabMergedStorage`, so a write here keeps another tab's panels.
 */
const keepOtherTabs = (stored: StoreFile, next: StoreFile, baseline: StoreFile): StoreFile => {
  if (stored.version !== next.version || !isRecord(next.state)) return next;
  const storedState = recordOf(stored.state);
  const baselineState = recordOf(baseline.state);
  const state: Record<string, unknown> = { ...next.state };
  for (const [field, local] of Object.entries(next.state)) {
    if (!isRecord(local)) continue;
    state[field] = mergeTabRecord(
      recordOf(storedState[field]),
      local,
      recordOf(baselineState[field]),
    );
  }
  return { ...next, state };
};

/** The right-panel store's atom, which a subscription can follow as the panel changes. */
export const rightPanelStoreAtom = Atom.writable(
  (get) => get(savedStoreAtom),
  (ctx, next: StoreFile) =>
    ctx.set(savedStoreAtom, keepOtherTabs(rightPanelNow(), next, ctx.get(savedStoreAtom))),
).pipe(Atom.keepAlive);

/** The right-panel store, whole: read it in `reads`; `set` replaces it. */
export const RightPanelStore = UiAtom.share(rightPanelStoreAtom, {
  name: "RightPanelStore",
  schema: StoredRecord,
});

const OptionalString = Schema.optional(Schema.String);

const SavedSurface = Schema.Union([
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
    tabMode: Schema.optional(Schema.String),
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
    detailTab: Schema.optional(
      Schema.Literals(["summary", "guide", "timeline", "code", "artifacts"]),
    ),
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
export type SavedSurface = typeof SavedSurface.Type;
const decodeSavedSurface = Schema.decodeUnknownOption(SavedSurface);

const SavedTerminal = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("terminal"),
  terminalIds: Schema.Array(Schema.String),
  activeTerminalId: OptionalString,
  splitDirection: Schema.optional(Schema.Literals(["horizontal", "vertical"])),
});
const decodeSavedTerminal = Schema.decodeUnknownOption(SavedTerminal);

const nonEmpty = (value: string) => value.length > 0;

/** DiffView's issue tab path: `projectId\ntracker\nhost\nscope\nkey`, then any `\nurl`. */
const issuePath = (issue: {
  readonly projectId: string;
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}) => [issue.projectId, issue.tracker, issue.host, issue.scope, issue.key].join("\n");

/** An apps/web surface as this panel's tab; null for one it has no tab for. */
export const tabOfSurface = (raw: unknown): PanelSurface | null => {
  const surface = Option.getOrNull(decodeSavedSurface(raw));
  if (surface === null) return null;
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
      const revealLine = Math.max(0, Math.trunc(surface.revealLine ?? 0)) || 0;
      return nonEmpty(surface.relativePath)
        ? {
            id: `file:${surface.relativePath}`,
            kind: "file",
            path: surface.relativePath,
            revealLine,
            ...(surface.tabMode === "preview" ? { tabMode: "preview" as const } : {}),
          }
        : null;
    }
    case "pull-request": {
      const tab = pullRequestTab(
        {
          host: (surface.host ?? "").toLowerCase(),
          repository: surface.repository,
          number: surface.number,
          projectId: surface.projectId,
        },
        null,
      );
      return surface.detailTab === undefined || tab.kind !== "pull-request"
        ? tab
        : { ...tab, detailTab: surface.detailTab };
    }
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

const enc = encodeURIComponent;

/** apps/web's pullRequestSurfaceId and issueSurfaceId. */
const pullRequestSurfaceId = (target: {
  readonly environmentId?: string | undefined;
  readonly projectId: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}) =>
  `pull-request:${target.environmentId === undefined ? "" : `${enc(target.environmentId)}:`}${enc(target.projectId)}:${target.host === "" ? "" : `${enc(target.host)}:`}${enc(target.repository)}:${target.number}`;
const issueSurfaceId = (target: {
  readonly environmentId?: string | undefined;
  readonly projectId: string;
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}) =>
  `issue:${target.environmentId === undefined ? "" : `${enc(target.environmentId)}:`}${enc(target.projectId)}:${target.tracker}:${target.host === "" ? "" : `${enc(target.host)}:`}${enc(target.scope.toLowerCase())}:${enc(target.key)}`;

/**
 * This panel's tab as apps/web saves it; null for a tab apps/web has no surface for (the branch's
 * own pull request) and for the terminal tab, whose terminals are saved as their own surfaces.
 * `environmentId` names the page's machine for a tab of the pull request or issue pages.
 */
export const surfaceOfTab = (
  tab: PanelSurface,
  environmentId?: string,
): Readonly<Record<string, unknown>> | null => {
  switch (tab.kind) {
    case "diff":
    case "files":
    case "subagents":
      return { id: tab.kind, kind: tab.kind };
    case "linked-items":
      return { id: "pull-requests", kind: "pull-requests" };
    case "browser-new":
      return { id: "browser:new", kind: "preview", resourceId: null };
    case "preview":
      return { id: `browser:${tab.path}`, kind: "preview", resourceId: tab.path };
    case "device":
      return {
        id: tab.device === undefined ? "device" : deviceTabId(tab.device),
        kind: "device",
        ...(tab.device === undefined ? {} : { target: tab.device }),
        ...(tab.title === undefined ? {} : { title: tab.title }),
      };
    case "file":
      return tab.attachment !== undefined
        ? {
            id: `attachment:${tab.attachment.attachmentId}`,
            kind: "file",
            relativePath: tab.attachment.name,
            revealLine: null,
            revealRequestId: 0,
            attachment: {
              type: "file",
              id: tab.attachment.attachmentId,
              name: tab.attachment.name,
              mimeType: tab.attachment.mimeType,
              sizeBytes: tab.attachment.sizeBytes,
            },
          }
        : {
            id: `file:${tab.path}`,
            kind: "file",
            relativePath: tab.path,
            revealLine: tab.revealLine > 0 ? tab.revealLine : null,
            revealRequestId: 0,
            ...(tab.tabMode === "preview" ? { tabMode: "preview" } : {}),
          };
    case "pull-request": {
      const [host = "", repository = "", number = "", pathProject = ""] = tab.path.split("\n");
      // A tab opened for the thread's own project names it only in its id.
      const projectId = pathProject || decodeURIComponent(tab.id.split(":")[1] ?? "");
      const count = Number(number);
      if (repository === "" || projectId === "" || !Number.isSafeInteger(count) || count < 1) {
        return null;
      }
      const target = {
        environmentId,
        projectId,
        host: host.toLowerCase(),
        repository,
        number: count,
      };
      return {
        id: pullRequestSurfaceId(target),
        kind: "pull-request",
        ...(environmentId === undefined ? {} : { environmentId }),
        projectId,
        ...(host === "" ? {} : { host: host.toLowerCase() }),
        repository,
        number: count,
        ...(tab.detailTab === undefined ? {} : { detailTab: tab.detailTab }),
      };
    }
    case "issue": {
      const [projectId = "", tracker = "", host = "", scope = "", key = "", url] =
        tab.path.split("\n");
      if (projectId === "" || tracker === "" || scope === "" || key === "") return null;
      const target = { environmentId, projectId, tracker, host: host.toLowerCase(), scope, key };
      return {
        id: issueSurfaceId(target),
        kind: "issue",
        ...(environmentId === undefined ? {} : { environmentId }),
        projectId,
        tracker,
        ...(host === "" ? {} : { host: host.toLowerCase() }),
        scope,
        key,
        ...(url === undefined || url === "" ? {} : { url }),
      };
    }
    case "thread":
      return { id: `thread:${tab.path}`, kind: "thread", threadId: tab.path };
    case "linked-thread":
      return {
        id: tab.id,
        kind: "linked-thread",
        viaEnvironmentId: tab.viaEnvironmentId,
        environmentId: tab.environmentId,
        threadId: tab.path,
        label: tab.label,
        title: tab.title,
      };
    case "terminal":
      return null;
  }
};

// Panel terminals: apps/web keeps each split group as its own `terminal:<id>` surface; this panel
// shows them all in one Terminal tab.

export const PanelTerminalGroup = Schema.Struct({
  terminalIds: Schema.Array(Schema.String),
  splitDirection: Schema.Literals(["horizontal", "vertical"]),
});
export type PanelTerminalGroup = typeof PanelTerminalGroup.Type;

export interface PanelTerminals {
  readonly groups: ReadonlyArray<PanelTerminalGroup>;
  readonly activeId: string;
}

const TERMINAL_TAB: PanelSurface = { id: "terminal", kind: "terminal", path: "", revealLine: 0 };

const terminalSurfaceOf = (group: PanelTerminalGroup, activeId: string) => {
  const first = group.terminalIds[0] ?? DEFAULT_TERMINAL_ID;
  return {
    id: `terminal:${first}`,
    kind: "terminal",
    resourceId: first,
    terminalIds: group.terminalIds,
    activeTerminalId: group.terminalIds.includes(activeId) ? activeId : first,
    ...(group.splitDirection === "vertical" ? { splitDirection: "vertical" } : {}),
  };
};

const isTerminalSurface = (surface: unknown) =>
  typeof surface === "object" &&
  surface !== null &&
  "kind" in surface &&
  surface.kind === "terminal";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};
const surfacesOf = (entry: Readonly<Record<string, unknown>>): ReadonlyArray<unknown> =>
  Array.isArray(entry.surfaces) ? entry.surfaces : [];
const entryOf = (store: StoreFile, key: string) =>
  recordOf(recordOf(recordOf(store.state).byThreadKey)[key]);

export interface SavedPanel {
  readonly surfaces: ReadonlyArray<PanelSurface>;
  /** The tab in front; empty when none is. */
  readonly activeId: string;
  /** The panel's terminals, when it has any. */
  readonly terminals: PanelTerminals | null;
}

/** The thread's panel as apps/web's store saves it, in this panel's tabs; null when none is. */
export const savedPanelIn = (store: StoreFile, key: string): SavedPanel | null => {
  const entry = entryOf(store, key);
  const raw = surfacesOf(entry);
  if (raw.length === 0) return null;
  const savedActive = typeof entry.activeSurfaceId === "string" ? entry.activeSurfaceId : null;
  const surfaces: Array<PanelSurface> = [];
  const groups: Array<PanelTerminalGroup> = [];
  let activeId = "";
  let activeTerminal = "";
  const seen = new Set<string>();
  for (const surface of raw) {
    const terminal = Option.getOrNull(decodeSavedTerminal(surface));
    if (terminal !== null) {
      const terminalIds = terminal.terminalIds.filter((id) => id.length > 0 && !seen.has(id));
      for (const id of terminalIds) seen.add(id);
      if (terminalIds.length === 0) continue;
      groups.push({ terminalIds, splitDirection: terminal.splitDirection ?? "horizontal" });
      if (!surfaces.some((tab) => tab.id === TERMINAL_TAB.id)) surfaces.push(TERMINAL_TAB);
      if (terminal.id === savedActive) {
        activeId = TERMINAL_TAB.id;
        activeTerminal = terminal.activeTerminalId ?? terminalIds[0]!;
      } else if (activeTerminal === "") {
        activeTerminal = terminal.activeTerminalId ?? "";
      }
      continue;
    }
    const tab = tabOfSurface(surface);
    if (tab === null || surfaces.some((kept) => kept.id === tab.id)) continue;
    surfaces.push(tab);
    if (isRecord(surface) && surface.id === savedActive) activeId = tab.id;
  }
  if (surfaces.length === 0) return null;
  const terminalIds = groups.flatMap((group) => group.terminalIds);
  return {
    surfaces,
    activeId,
    terminals:
      groups.length === 0
        ? null
        : {
            groups,
            activeId: terminalIds.includes(activeTerminal) ? activeTerminal : terminalIds[0]!,
          },
  };
};

type ThreadRef = { readonly environmentId: string; readonly threadId: string };
const keyOf = (ref: ThreadRef) =>
  scopedThreadKey({
    environmentId: EnvironmentId.make(ref.environmentId),
    threadId: ThreadId.make(ref.threadId),
  });

/** The thread's panel as saved now, for code outside the component tree. */
export const savedPanel = (ref: ThreadRef): SavedPanel | null =>
  savedPanelIn(rightPanelNow(), keyOf(ref));

/** The tab in front of the thread's panel, as saved now. */
export const savedFrontTab = (ref: ThreadRef): PanelSurface | null => {
  const saved = savedPanel(ref);
  return saved?.surfaces.find((surface) => surface.id === saved.activeId) ?? null;
};

export const PanelChange = Schema.Union([
  /** The panel's tabs and the one in front, as the panel shows them. */
  Schema.TaggedStruct("SetTabs", {
    key: Schema.String,
    surfaces: Schema.Array(PanelSurfaceSchema),
    activeId: Schema.String,
    /** A pop-out panel's: the conversations it doesn't show stay saved for the main window. */
    keepConversations: Schema.Boolean,
  }),
  /** apps/web's openDevice: the device's tab, in front, in place of a picking tab. */
  Schema.TaggedStruct("OpenDeviceTab", { key: Schema.String, target: DeviceTabTarget }),
  /** apps/web's closeStoppedDevice: the tabs close in every thread of the environment. */
  Schema.TaggedStruct("CloseTabsIn", {
    environmentId: Schema.String,
    ids: Schema.Array(Schema.String),
  }),
  /** The panel's terminals, after the Terminal tab split, closed or picked one. */
  Schema.TaggedStruct("SetTerminals", {
    key: Schema.String,
    groups: Schema.Array(PanelTerminalGroup),
    activeId: Schema.String,
  }),
]);
export type PanelChange = typeof PanelChange.Type;

const withEntry = (
  store: StoreFile,
  key: string,
  change: (entry: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
): StoreFile => {
  const state = recordOf(store.state);
  const byThreadKey = recordOf(state.byThreadKey);
  return {
    ...store,
    state: {
      threadPanelVisibilityByThreadKey: {},
      ...state,
      byThreadKey: { ...byThreadKey, [key]: change(recordOf(byThreadKey[key])) },
    },
    version: store.version ?? STORE_VERSION,
  };
};

const environmentOfKey = (key: string) => parseScopedThreadKey(key)?.environmentId;

const isConversation = (surface: unknown) =>
  isRecord(surface) && (surface.kind === "thread" || surface.kind === "linked-thread");

const setTabs = (
  entry: Readonly<Record<string, unknown>>,
  key: string,
  change: Extract<PanelChange, { _tag: "SetTabs" }>,
) => {
  const previous = surfacesOf(entry);
  const terminals = previous.filter(isTerminalSurface);
  const environmentId = environmentOfKey(key);
  const surfaces: Array<unknown> = [];
  let activeSurfaceId: string | null = null;
  for (const tab of change.surfaces) {
    if (tab.kind === "terminal") {
      const kept =
        terminals.length > 0
          ? terminals
          : [
              terminalSurfaceOf(
                { terminalIds: [DEFAULT_TERMINAL_ID], splitDirection: "horizontal" },
                DEFAULT_TERMINAL_ID,
              ),
            ];
      surfaces.push(...kept);
      if (tab.id === change.activeId) {
        const front = typeof entry.activeSurfaceId === "string" ? entry.activeSurfaceId : null;
        activeSurfaceId = kept.some((surface) => recordOf(surface).id === front)
          ? front
          : String(recordOf(kept[0]).id);
      }
      continue;
    }
    const surface = surfaceOfTab(tab, environmentId);
    if (surface === null) continue;
    surfaces.push(surface);
    if (tab.id === change.activeId) activeSurfaceId = String(surface.id);
  }
  const ids = new Set(surfaces.map((surface) => recordOf(surface).id));
  // Tabs this app can't show (a newer kind apps/web saved) stay, as do the conversations a
  // pop-out hides.
  surfaces.push(
    ...previous.filter(
      (surface) =>
        !ids.has(recordOf(surface).id) &&
        !isTerminalSurface(surface) &&
        (tabOfSurface(surface) === null || (change.keepConversations && isConversation(surface))),
    ),
  );
  return { ...entry, surfaces, activeSurfaceId };
};

const setTerminals = (
  entry: Readonly<Record<string, unknown>>,
  change: Extract<PanelChange, { _tag: "SetTerminals" }>,
) => {
  const previous = surfacesOf(entry);
  const at = previous.findIndex(isTerminalSurface);
  const others = previous.filter((surface) => !isTerminalSurface(surface));
  const terminals = change.groups
    .filter((group) => group.terminalIds.length > 0)
    .map((group) => terminalSurfaceOf(group, change.activeId));
  const index =
    at === -1 ? others.length : previous.slice(0, at).filter((s) => !isTerminalSurface(s)).length;
  const surfaces = [...others.slice(0, index), ...terminals, ...others.slice(index)];
  const front = typeof entry.activeSurfaceId === "string" ? entry.activeSurfaceId : null;
  const terminalInFront = previous.some(
    (surface) => isTerminalSurface(surface) && recordOf(surface).id === front,
  );
  const activeSurfaceId = !terminalInFront
    ? front
    : (terminals.find((surface) => surface.terminalIds.includes(change.activeId))?.id ??
      terminals[0]?.id ??
      null);
  return { ...entry, surfaces, activeSurfaceId };
};

/** `change` applied to the store as it is, every field it doesn't name kept. */
export const applyPanelChange = (store: StoreFile, change: PanelChange): StoreFile => {
  switch (change._tag) {
    case "SetTabs":
      return withEntry(store, change.key, (entry) => setTabs(entry, change.key, change));
    case "SetTerminals":
      return withEntry(store, change.key, (entry) => setTerminals(entry, change));
    case "OpenDeviceTab":
      return withEntry(store, change.key, (entry) => {
        const id = deviceTabId(change.target);
        const previous = surfacesOf(entry);
        if (previous.some((surface) => recordOf(surface).id === id)) return entry;
        const surface = { id, kind: "device", target: change.target };
        const replaced = previous.map((saved) =>
          recordOf(saved).id === "device" ? surface : saved,
        );
        return {
          ...entry,
          surfaces: replaced.includes(surface) ? replaced : [...replaced, surface],
          activeSurfaceId: id,
        };
      });
    case "CloseTabsIn": {
      let next = store;
      for (const key of Object.keys(recordOf(recordOf(store.state).byThreadKey))) {
        if (environmentOfKey(key) !== change.environmentId) continue;
        const entry = entryOf(store, key);
        const previous = surfacesOf(entry);
        const kept = previous.filter(
          (surface) => !change.ids.includes(String(recordOf(surface).id)),
        );
        if (kept.length === previous.length) continue;
        const front = typeof entry.activeSurfaceId === "string" ? entry.activeSurfaceId : null;
        const index = previous.findIndex((surface) => recordOf(surface).id === front);
        const activeSurfaceId =
          front === null || !change.ids.includes(front)
            ? front
            : (() => {
                const before = previous
                  .slice(0, index)
                  .filter((surface) => !change.ids.includes(String(recordOf(surface).id))).length;
                const after = kept[Math.min(before, kept.length - 1)];
                return after === undefined ? null : String(recordOf(after).id);
              })();
        next = withEntry(next, key, () => ({ ...entry, surfaces: kept, activeSurfaceId }));
      }
      return next;
    }
  }
};

/** The right-panel store, written by change: setting it applies a `PanelChange` to the store as it is then. */
export const rightPanelChangeAtom = Atom.writable(
  (get) => get(rightPanelStoreAtom),
  (ctx, change: PanelChange) =>
    ctx.set(rightPanelStoreAtom, applyPanelChange(ctx.get(rightPanelStoreAtom), change)),
);

/** Applies `change` to the right-panel store, as a component's Command. */
export class ChangeRightPanel extends Command.Service<ChangeRightPanel>()(
  "t3/panel/ChangeRightPanel",
  { args: { change: PanelChange } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ change }) =>
          Effect.sync(() => registry.set(rightPanelChangeAtom, change)),
    ),
  );
}

/** The thread's key in the store. */
export const rightPanelKeyOf = keyOf;
