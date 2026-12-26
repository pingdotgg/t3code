import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Command from "effect/ui/Command";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { readStoredText, writeStoredText } from "../../lib/storage.ts";
import { IssueRefArgs } from "../issue/issueRef.ts";
import { PullRequestRefArgs } from "../pullRequest/pullRequestRef.ts";
import { PanelSurface } from "./panelSurface.ts";
import { surfaceOfTab, tabOfSurface } from "./rightPanelStore.ts";

/** Whose right panel a closed tab came from: a thread's, or a new-thread draft's. */
export const ClosedViewOwner = Schema.Union([
  Schema.TaggedStruct("Thread", { environmentId: EnvironmentId, threadId: ThreadId }),
  Schema.TaggedStruct("Draft", {
    draftId: Schema.String,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  }),
]);
export type ClosedViewOwner = typeof ClosedViewOwner.Type;

/**
 * apps/web's closed-view entry: a right-panel tab, a browser tab's session, or the pull request or
 * issue the global pages had open. The newest first.
 */
export const ClosedView = Schema.Union([
  Schema.TaggedStruct("PanelTab", {
    id: Schema.String,
    owner: ClosedViewOwner,
    surface: PanelSurface,
  }),
  Schema.TaggedStruct("Browser", {
    id: Schema.String,
    owner: ClosedViewOwner,
    snapshot: PreviewSessionSnapshot,
  }),
  Schema.TaggedStruct("PullRequestTab", { id: Schema.String, ref: PullRequestRefArgs }),
  Schema.TaggedStruct("IssueTab", { id: Schema.String, ref: IssueRefArgs }),
]);
export type ClosedView = typeof ClosedView.Type;
/** A view before it has its id. */
export type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

const CLOSED_VIEWS_LIMIT = 20;

/** An incognito browser tab is not saved; it is reopenable only while the page lives. */
const isPersistent = (view: ClosedView) =>
  view._tag !== "Browser" || view.snapshot.profileId !== INCOGNITO_BROWSER_PROFILE_ID;

/** The panel `owner` keeps its tabs under: its thread's key, as the right-panel store's. */
export const ownerKey = (owner: ClosedViewOwner) =>
  scopedThreadKey({ environmentId: owner.environmentId, threadId: owner.threadId });

/** The view's own key, which is also its id: one entry per view. */
export const closedViewKey = (view: WithoutId<ClosedView>): string => {
  switch (view._tag) {
    case "PanelTab":
      return `tab:${ownerKey(view.owner)}:${view.surface.id}`;
    case "Browser":
      return `browser:${ownerKey(view.owner)}:${view.snapshot.tabId}`;
    case "PullRequestTab":
      return `pull-request:${JSON.stringify(view.ref)}`;
    case "IssueTab":
      return `issue:${JSON.stringify(view.ref)}`;
  }
};

// apps/web's closed-view store (`t3code:closed-views:v2`), which both apps read and write. Each
// entry is read on its own, so one this version cannot read is kept as it was, not the list.
const STORE_KEY = "t3code:closed-views:v2";
const STORE_VERSION = 3;

const ThreadRef = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
const SavedEntry = Schema.Union([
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
const decodeEntry = Schema.decodeUnknownOption(SavedEntry);
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ state: Schema.Struct({ entries: Schema.Array(Schema.Unknown) }) }),
  ),
);
const encodeSnapshot = Schema.encodeSync(PreviewSessionSnapshot);

// apps/web's PULL_REQUESTS_PANEL_REF and ISSUES_PANEL_REF: the global pages' shared panels.
const PULL_REQUESTS_PAGE = {
  environmentId: "pull-requests-panel",
  threadId: "pull-requests-panel",
};
const ISSUES_PAGE = { environmentId: "issues-panel", threadId: "issues-panel" };
const isPage = (ref: typeof ThreadRef.Type, page: typeof PULL_REQUESTS_PAGE) =>
  ref.environmentId === page.environmentId && ref.threadId === page.threadId;

const withId = (view: WithoutId<ClosedView>): ClosedView => {
  const id = closedViewKey(view);
  switch (view._tag) {
    case "PanelTab":
      return { ...view, id };
    case "Browser":
      return { ...view, id };
    case "PullRequestTab":
      return { ...view, id };
    case "IssueTab":
      return { ...view, id };
  }
};

/** An apps/web entry as this app's view; null for one it has no view for. */
const viewOfEntry = (raw: unknown): ClosedView | null =>
  Option.match(decodeEntry(raw), {
    onNone: () => null,
    onSome: (entry): ClosedView | null => {
      const owner = { _tag: "Thread" as const, ...entry.threadRef };
      if (entry.kind === "browser")
        return withId({ _tag: "Browser", owner, snapshot: entry.snapshot });
      const tab = tabOfSurface(entry.surface);
      if (tab === null) return null;
      const pullRequestsPage = isPage(entry.threadRef, PULL_REQUESTS_PAGE);
      if (pullRequestsPage || isPage(entry.threadRef, ISSUES_PAGE)) {
        // The pages list every environment's items, so a tab there names its environment.
        const surface = entry.surface as { readonly environmentId?: unknown };
        if (typeof surface.environmentId !== "string" || surface.environmentId === "") return null;
        const environmentId = EnvironmentId.make(surface.environmentId);
        if (pullRequestsPage && tab.kind === "pull-request") {
          const [host = "", repository = "", number = "", projectId = ""] = tab.path.split("\n");
          return withId({
            _tag: "PullRequestTab",
            ref: {
              environmentId,
              projectId: ProjectId.make(projectId),
              host,
              repository,
              number: Number(number),
            },
          });
        }
        if (!pullRequestsPage && tab.kind === "issue") {
          const [projectId = "", tracker = "", host = "", scope = "", key = ""] =
            tab.path.split("\n");
          return Option.match(
            decodeIssueRef({ environmentId, projectId, tracker, host, scope, key }),
            {
              onNone: () => null,
              onSome: (ref) => withId({ _tag: "IssueTab", ref }),
            },
          );
        }
        return null;
      }
      return withId({ _tag: "PanelTab", owner, surface: tab });
    },
  });
const decodeIssueRef = Schema.decodeUnknownOption(IssueRefArgs);

/** This app's view as apps/web saves it; null for one apps/web has no entry for. */
const entryOfView = (view: ClosedView): Readonly<Record<string, unknown>> | null => {
  switch (view._tag) {
    case "Browser":
      return {
        id: view.id,
        kind: "browser",
        threadRef: { environmentId: view.owner.environmentId, threadId: view.owner.threadId },
        snapshot: encodeSnapshot(view.snapshot),
      };
    case "PanelTab": {
      const surface = surfaceOfTab(view.surface);
      return surface === null
        ? null
        : {
            id: view.id,
            kind: "panel-tab",
            threadRef: { environmentId: view.owner.environmentId, threadId: view.owner.threadId },
            surface,
          };
    }
    case "PullRequestTab": {
      const { environmentId, projectId, host, repository, number } = view.ref;
      const surface = surfaceOfTab(
        {
          id: `pull-request:${encodeURIComponent(projectId)}`,
          kind: "pull-request",
          path: `${host}\n${repository}\n${number}\n${projectId}`,
          revealLine: 0,
        },
        environmentId,
      );
      return surface === null
        ? null
        : { id: view.id, kind: "panel-tab", threadRef: PULL_REQUESTS_PAGE, surface };
    }
    case "IssueTab": {
      const { environmentId, projectId, tracker, host, scope, key } = view.ref;
      const surface = surfaceOfTab(
        {
          id: "issue",
          kind: "issue",
          path: [projectId, tracker, host, scope, key].join("\n"),
          revealLine: 0,
        },
        environmentId,
      );
      return surface === null
        ? null
        : { id: view.id, kind: "panel-tab", threadRef: ISSUES_PAGE, surface };
    }
  }
};

/** Entries this version could not read when it last read the store, kept as they were. */
let unreadEntries: ReadonlyArray<unknown> = [];

const readSaved = (): ReadonlyArray<ClosedView> => {
  const entries = Option.match(decodeFile(readStoredText(STORE_KEY) ?? ""), {
    onNone: () => [],
    onSome: (file) => file.state.entries,
  });
  const views: Array<ClosedView> = [];
  const unread: Array<unknown> = [];
  for (const entry of entries) {
    const view = viewOfEntry(entry);
    if (view === null) unread.push(entry);
    else if (!views.some((kept) => kept.id === view.id)) views.push(view);
  }
  unreadEntries = unread;
  return views;
};

const save = (views: ReadonlyArray<ClosedView>) => {
  const entries = [
    ...views.filter(isPersistent).flatMap((view) => {
      const entry = entryOfView(view);
      return entry === null ? [] : [entry];
    }),
    ...unreadEntries,
  ].slice(0, CLOSED_VIEWS_LIMIT);
  writeStoredText(STORE_KEY, JSON.stringify({ state: { entries }, version: STORE_VERSION }));
};

/**
 * apps/web's closed-view store, for this app: every right panel's closed tabs, newest first. Read
 * from storage when a registry first reads it, so each page reads its own.
 */
export const closedViewsAtom = Atom.writable(
  (): ReadonlyArray<ClosedView> => readSaved(),
  (ctx, next: ReadonlyArray<ClosedView>) => ctx.setSelf(next),
).pipe(Atom.keepAlive);

/** Sets the list, saving what outlives the page. */
export const writeClosedViews = (
  registry: AtomRegistry.AtomRegistry,
  change: (list: ReadonlyArray<ClosedView>) => ReadonlyArray<ClosedView>,
) => {
  const next = change(registry.get(closedViewsAtom));
  registry.set(closedViewsAtom, next);
  save(next);
};

/** apps/web's remember: newest first, one entry per view, twenty at most. */
export function rememberClosedViews(
  current: ReadonlyArray<ClosedView>,
  views: ReadonlyArray<ClosedView>,
): ReadonlyArray<ClosedView> {
  return views
    .reduce<ReadonlyArray<ClosedView>>(
      (list, view) => [view, ...list.filter((entry) => entry.id !== view.id)],
      current,
    )
    .slice(0, CLOSED_VIEWS_LIMIT);
}

/** apps/web's defer: a view that could not reopen yet waits behind the others. */
export const deferClosedView = (current: ReadonlyArray<ClosedView>, view: ClosedView) => [
  ...current.filter((entry) => entry.id !== view.id),
  view,
];

/** Remembers closed views, newest last in `views`. */
export class RememberClosedViews extends Command.Service<RememberClosedViews>()(
  "t3/RememberClosedViews",
  { args: { views: Schema.Array(ClosedView) } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ views }) =>
          Effect.sync(() => writeClosedViews(registry, (list) => rememberClosedViews(list, views))),
    ),
  );
}

/** Lets go of closed views: reopened, or gone with what held them. */
export class ForgetClosedViews extends Command.Service<ForgetClosedViews>()(
  "t3/ForgetClosedViews",
  { args: { ids: Schema.Array(Schema.String) } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ ids }) =>
          Effect.sync(() =>
            writeClosedViews(registry, (list) => list.filter((entry) => !ids.includes(entry.id))),
          ),
    ),
  );
}

/** A closed view its panel could not reopen: it waits behind the others, as apps/web's defer. */
export class DeferClosedView extends Command.Service<DeferClosedView>()("t3/DeferClosedView", {
  args: { view: ClosedView },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ view }) =>
          Effect.sync(() => writeClosedViews(registry, (list) => deferClosedView(list, view))),
    ),
  );
}

/**
 * What reopening put back into a panel, by the panel's owner key: the panel takes it in when it
 * shows, mounted already or later, as apps/web's right-panel store holds a tab for a thread that
 * is not on screen.
 */
export const pendingPanelRestoresAtom = Atom.family((_ownerKey: string) =>
  Atom.make<ReadonlyArray<ClosedView>>([]).pipe(Atom.keepAlive),
);

/** Hands reopened views to the panel `ownerKey` names. */
export class QueuePanelRestore extends Command.Service<QueuePanelRestore>()(
  "t3/QueuePanelRestore",
  { args: { ownerKey: Schema.String, view: ClosedView } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ ownerKey, view }) =>
          Effect.sync(() =>
            registry.update(pendingPanelRestoresAtom(ownerKey), (views) => [...views, view]),
          ),
    ),
  );
}

/** The panel took its reopened views in. */
export class ClearPanelRestores extends Command.Service<ClearPanelRestores>()(
  "t3/ClearPanelRestores",
  { args: { ownerKey: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ ownerKey }) =>
          Effect.sync(() => registry.set(pendingPanelRestoresAtom(ownerKey), [])),
    ),
  );
}

/** apps/web's ReopenOwnerState, from live state. */
export interface ReopenOwnerState {
  readonly environmentKnown: boolean;
  readonly catalogReady: boolean;
  readonly ownerExists: boolean;
  /** False only for a side chat tab whose thread is gone. */
  readonly sideChatExists: boolean;
  readonly shellLive: boolean;
  /** Whether the owner's panel already shows this view. */
  readonly alreadyOpen: boolean;
}

/**
 * apps/web's planNextReopen: the views to forget (their computer is gone, or they show already),
 * and the newest one to reopen. An owner whose list has not loaded stops the plan, so nothing is
 * skipped over by mistake; one the loaded list lacks is passed over and kept.
 */
export function planNextReopen(
  entries: ReadonlyArray<ClosedView>,
  ownerState: (entry: ClosedView) => ReopenOwnerState,
): { readonly drop: ReadonlyArray<ClosedView>; readonly restore: ClosedView | null } {
  const drop: Array<ClosedView> = [];
  for (const entry of entries) {
    const owner = ownerState(entry);
    if (!owner.environmentKnown) {
      if (!owner.catalogReady) break;
      drop.push(entry);
      continue;
    }
    if (!owner.ownerExists || !owner.sideChatExists) {
      if (owner.shellLive) continue;
      break;
    }
    if (owner.alreadyOpen) {
      drop.push(entry);
      continue;
    }
    return { drop, restore: entry };
  }
  return { drop, restore: null };
}
