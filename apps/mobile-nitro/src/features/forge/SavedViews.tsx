import { useAtomValue } from "@effect/atom-react";
import {
  type SavedViewIdentity,
  savedViewNameError,
  savedViewSelection,
} from "@t3tools/client-runtime/saved-views";
import { msg, select } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { Preferences } from "../../state/preferences.logic.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { FilterMenuChip } from "../../ui/MenuChips.tsx";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";
import { alert, prompt } from "../../ui/uikit.ts";

type Identity = typeof SavedViewIdentity.Type;
export type SavedViewList = "pullRequest" | "issue";

const KEYS = {
  pullRequest: "pullRequestSavedViews",
  issue: "issueSavedViews",
} as const satisfies Record<SavedViewList, keyof Preferences>;

const viewsOf = (preferences: Preferences, list: SavedViewList): ReadonlyArray<Identity> =>
  preferences[KEYS[list]];

function persistViews<View extends Identity>(
  list: SavedViewList,
  transform: (views: ReadonlyArray<View>) => ReadonlyArray<View>,
) {
  // Each list's views are only ever written back to the key they were read from.
  const current = viewsOf(readPreferences(), list) as ReadonlyArray<View>;
  return savePreferences({ [KEYS[list]]: transform(current) } as Partial<Preferences>);
}

/** apps/mobile's SavedViewsMenu: apply, save, update, rename and delete a list's views. */
export function SavedViewsChip<Scope extends object>(props: {
  readonly list: SavedViewList;
  readonly scope: Scope;
  readonly onClear?: () => void;
  readonly matches: (view: Scope, scope: Scope) => boolean;
  readonly suggestedName: string;
  readonly onApply: (view: Scope & Identity) => void;
}) {
  type View = Scope & Identity;
  const m = useMessages();
  const views = viewsOf(useAtomValue(preferencesAtom), props.list) as ReadonlyArray<View>;
  const [selectedId, setSelectedId] = useState<string | null | false>(null);
  const { view: selectedView, modified } = savedViewSelection(views, selectedId, (view) =>
    props.matches(view, props.scope),
  );
  if (selectedId !== false && (selectedView?.id ?? null) !== selectedId) {
    setSelectedId(selectedView?.id ?? null);
  }
  // apps/mobile's text prompt; an invalid name explains itself in an alert.
  const editName = async (view?: View) => {
    const list = props.list;
    const value = await prompt({
      title: view
        ? m(msg`${select({ list }, { pullRequest: "Rename PR view", other: "Rename issue view" })}`)
        : m(msg`${select({ list }, { pullRequest: "Save PR view", other: "Save issue view" })}`),
      initialValue: view?.name ?? props.suggestedName,
      confirmText: m(msg("Save")),
    });
    if (value === undefined) return;
    const error = savedViewNameError(value, viewsOf(readPreferences(), props.list), view?.id, mNow);
    if (error) {
      alert(mNow(msg("Could not save view")), error);
      return;
    }
    const id = view?.id ?? randomUUID();
    const name = value.trim();
    await persistViews<View>(props.list, (current) =>
      view
        ? current.map((item) => (item.id === view.id ? { ...item, name } : item))
        : [...current, { ...props.scope, id, name }],
    );
    setSelectedId(id);
  };
  const { onClear } = props;
  const items: NavigationFilter[] = [
    ...views.map((view) => ({
      id: `apply:${view.id}`,
      title: view.name,
      group: m(msg({ context: "saved filter views menu" })`Views`),
      on: selectedView?.id === view.id && !modified,
    })),
    ...(selectedView && onClear
      ? [{ id: "clear", title: m(msg("Clear view")), group: "", on: false }]
      : []),
    { id: "save", title: m(msg("Save current view…")), group: "", on: false },
    ...(selectedView
      ? [
          ...(modified
            ? [{ id: "update", title: m(msg("Update saved view")), group: "", on: false }]
            : []),
          { id: "rename", title: m(msg("Rename view…")), group: "", on: false },
          { id: "delete", title: m(msg("Delete view")), group: "", on: false },
        ]
      : []),
  ];
  return (
    <FilterMenuChip
      label={
        selectedView
          ? `${selectedView.name}${modified ? " *" : ""}`
          : m(msg({ context: "saved filter views menu" })`Views`)
      }
      active={selectedView !== undefined}
      accessibilityTitle={m(
        msg`${select({ list: props.list }, { pullRequest: "Saved pull request views", other: "Saved issue views" })}`,
      )}
      items={items}
      onSelect={(id) => {
        const view = views.find((item) => `apply:${item.id}` === id);
        if (view) {
          setSelectedId(view.id);
          props.onApply(view);
        } else if (id === "clear" && selectedView && onClear) {
          setSelectedId(false);
          onClear();
        } else if (id === "save") void editName();
        else if (id === "rename" && selectedView) void editName(selectedView);
        else if (id === "update" && selectedView)
          void persistViews<View>(props.list, (current) =>
            current.map((item) =>
              item.id === selectedView.id ? { ...item, ...props.scope } : item,
            ),
          );
        else if (id === "delete" && selectedView) {
          setSelectedId(null);
          void persistViews<View>(props.list, (current) =>
            current.filter((item) => item.id !== selectedView.id),
          );
        }
      }}
    />
  );
}
