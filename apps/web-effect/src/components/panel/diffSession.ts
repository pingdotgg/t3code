import * as Atom from "effect/reactivity/Atom";
import * as UiAtom from "effect/ui/UiAtom";
import * as Schema from "effect/Schema";

import { CodeTop } from "../pullRequest/codeViewTop.ts";

/**
 * apps/web's diff panel session store: the whitespace toggle, which every thread's diff follows
 * until the page reloads. Null follows the client's setting.
 */
export const DiffWhitespaceOverride = UiAtom.share(
  Atom.make<boolean | null>(null).pipe(Atom.keepAlive),
  { name: "DiffWhitespaceOverride", schema: Schema.NullOr(Schema.Boolean) },
);

/**
 * apps/web's session store for the panel's folds and scroll positions: by scope key
 * (`${environmentId}:${thread}:${scope}`), the files folded and those whose fold was set, and the
 * place each scope was scrolled to: its file, offset and top line, as apps/web's positionByScopeKey. Held for the app's life, as apps/web's, in this app's registry.
 */
export interface DiffViewSessionState {
  readonly collapsedFileKeysByScopeKey: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly knownFileKeysByScopeKey: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly anchorByScopeKey: Readonly<Record<string, CodeTop>>;
  /** The file tree's collapsed folders by panel key: per thread, so a scope change keeps them. */
  readonly collapsedFoldersByPanelKey: Readonly<Record<string, ReadonlyArray<string>>>;
}

export const EMPTY_DIFF_VIEW_SESSION: DiffViewSessionState = {
  collapsedFileKeysByScopeKey: {},
  knownFileKeysByScopeKey: {},
  anchorByScopeKey: {},
  collapsedFoldersByPanelKey: {},
};

const DiffViewSessionSchema = Schema.Struct({
  collapsedFileKeysByScopeKey: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  knownFileKeysByScopeKey: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  anchorByScopeKey: Schema.Record(Schema.String, CodeTop),
  collapsedFoldersByPanelKey: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});

/** A panel's folds by `${scope}:${path}`, and the file each scope was scrolled to. */
export interface PanelView {
  readonly collapsed: Readonly<Record<string, boolean>>;
  readonly anchors: Readonly<Record<string, CodeTop>>;
  readonly collapsedFolders: ReadonlySet<string>;
}

/** What a panel saves: its folds, replacing what the session holds for it, or one scope's place. */
export type DiffViewChange = {
  readonly panelKey: string;
  readonly collapsed?: PanelView["collapsed"];
  readonly anchor?: { readonly scope: string; readonly top: CodeTop };
  readonly collapsedFolders?: ReadonlyArray<string>;
};

/**
 * A file id's scope and path: the scope is `branch`, `unstaged` or `<kind>:<id>`, a Git scope's
 * followed by `@<checkout>`.
 */
const scopeOf = (id: string) => {
  const parts = id.split(":");
  const kind = parts[0]?.split("@")[0];
  const length = kind === "branch" || kind === "unstaged" ? 1 : 2;
  return parts.length <= length
    ? null
    : { scope: parts.slice(0, length).join(":"), path: parts.slice(length).join(":") };
};

/** The panel `panelKey`'s view as the session holds it. */
export const panelViewOf = (session: DiffViewSessionState, panelKey: string): PanelView => {
  const prefix = `${panelKey}:`;
  const collapsed: Record<string, boolean> = {};
  for (const [scopeKey, known] of Object.entries(session.knownFileKeysByScopeKey)) {
    if (!scopeKey.startsWith(prefix)) continue;
    const scope = scopeKey.slice(prefix.length);
    const folded = new Set(session.collapsedFileKeysByScopeKey[scopeKey] ?? []);
    for (const path of known) collapsed[`${scope}:${path}`] = folded.has(path);
  }
  const anchors: Record<string, CodeTop> = {};
  for (const [scopeKey, anchor] of Object.entries(session.anchorByScopeKey)) {
    if (scopeKey.startsWith(prefix)) anchors[scopeKey.slice(prefix.length)] = anchor;
  }
  return {
    collapsed,
    anchors,
    collapsedFolders: new Set(session.collapsedFoldersByPanelKey[panelKey] ?? []),
  };
};

const withPanelView = (
  session: DiffViewSessionState,
  { panelKey, collapsed, anchor, collapsedFolders }: DiffViewChange,
): DiffViewSessionState => {
  const prefix = `${panelKey}:`;
  if (collapsedFolders !== undefined)
    session = {
      ...session,
      collapsedFoldersByPanelKey: {
        ...session.collapsedFoldersByPanelKey,
        [panelKey]: collapsedFolders,
      },
    };
  const anchorByScopeKey =
    anchor === undefined
      ? session.anchorByScopeKey
      : { ...session.anchorByScopeKey, [`${prefix}${anchor.scope}`]: anchor.top };
  if (collapsed === undefined) return { ...session, anchorByScopeKey };
  const others = <A>(record: Readonly<Record<string, A>>) =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith(prefix)));
  const known: Record<string, Array<string>> = {};
  const folded: Record<string, Array<string>> = {};
  for (const [id, isFolded] of Object.entries(collapsed)) {
    const parts = scopeOf(id);
    if (parts === null) continue;
    const scopeKey = `${prefix}${parts.scope}`;
    (known[scopeKey] ??= []).push(parts.path);
    if (isFolded) (folded[scopeKey] ??= []).push(parts.path);
  }
  return {
    collapsedFileKeysByScopeKey: { ...others(session.collapsedFileKeysByScopeKey), ...folded },
    knownFileKeysByScopeKey: { ...others(session.knownFileKeysByScopeKey), ...known },
    anchorByScopeKey,
    collapsedFoldersByPanelKey: session.collapsedFoldersByPanelKey,
  };
};

const sessionAtom = Atom.make<DiffViewSessionState>(EMPTY_DIFF_VIEW_SESSION).pipe(Atom.keepAlive);

/** The session's folds and anchors; `set` applies a `DiffViewChange`. */
export const DiffViewSession = UiAtom.share(
  Atom.writable(
    (get) => get(sessionAtom),
    (ctx, change: DiffViewChange) =>
      ctx.set(sessionAtom, withPanelView(ctx.get(sessionAtom), change)),
  ),
  { name: "DiffViewSession", schema: DiffViewSessionSchema },
);
