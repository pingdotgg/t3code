import {
  EnvironmentId,
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewSessionSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";

import { readStoredText, storedJson } from "../../lib/storage.ts";
import { IssueRefArgs } from "../issue/issueRef.ts";
import { PullRequestRefArgs } from "../pullRequest/pullRequestRef.ts";
import {
  APPS_WEB_CLOSED_VIEWS_KEY,
  appsWebPersistedState,
  closedViewsFromAppsWeb,
} from "./appsWebPanels.ts";
import { PanelSurface } from "./panelSurface.ts";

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

// The saved list is read entry by entry, so one entry this version cannot read is dropped, not
// the list, as apps/web's migrate filters its entries.
const savedClosedViews = storedJson(
  "t3code:web-effect:closed-views:v1",
  Schema.Array(Schema.Unknown),
);
const decodeView = Schema.decodeUnknownOption(ClosedView);
const encodeView = Schema.encodeSync(ClosedView);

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

/** The saved entries this version can read; the rest are dropped. */
export const closedViewsFrom = (saved: ReadonlyArray<unknown>): ReadonlyArray<ClosedView> =>
  saved.flatMap((entry) => Option.toArray(decodeView(entry)));

/**
 * The saved list; on a first run, apps/web's closed views, saved as this app's. apps/web's own
 * key stays as it is, for a user who goes back to apps/web.
 */
const readSaved = (): ReadonlyArray<ClosedView> =>
  Option.match(savedClosedViews.read(), {
    onSome: closedViewsFrom,
    onNone: () => {
      const views = rememberClosedViews(
        [],
        closedViewsFromAppsWeb(appsWebPersistedState(readStoredText(APPS_WEB_CLOSED_VIEWS_KEY)))
          .map(withId)
          .filter(isPersistent)
          .toReversed(),
      );
      if (views.length > 0) savedClosedViews.write(views.map((view) => encodeView(view)));
      return views;
    },
  });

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
  savedClosedViews.write(next.filter(isPersistent).map((view) => encodeView(view)));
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
