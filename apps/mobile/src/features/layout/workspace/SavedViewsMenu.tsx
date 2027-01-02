import { useAtomValue } from "@effect/atom-react";
import {
  type SavedViewIdentity as SavedViewIdentitySchema,
  savedViewNameError,
  savedViewSelection,
} from "@t3tools/client-runtime/saved-views";
import { useGT, useMessages, select } from "gt-react-native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";
import * as Dialog from "../../../components/ui/Dialog";
import type { MenuProps } from "../../../components/ui/Menu.types";
import { uuidv4 } from "../../../lib/uuid";
import type { Preferences } from "../../../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";
import { ListFilterMenu } from "./ListFilterMenu";

type SavedViewIdentity = typeof SavedViewIdentitySchema.Type;
const EMPTY_SAVED_VIEWS: ReadonlyArray<never> = [];

export function SavedViewsMenu<Scope extends object>({
  read,
  write,
  list,
  suggestedName,
  scope,
  onClear,
  matches,
  onApply,
}: {
  read: (preferences: Preferences) => ReadonlyArray<Scope & SavedViewIdentity> | undefined;
  write: (views: ReadonlyArray<Scope & SavedViewIdentity>) => Partial<Preferences>;
  /** Picks whole translated sentences for this list; never inject it into copy. */
  list: "pullRequest" | "issue";
  suggestedName: string;
  scope: Scope;
  onClear?: () => void;
  matches: (view: Scope, scope: Scope) => boolean;
  onApply: (view: Scope & SavedViewIdentity) => Promise<void> | void;
}) {
  type View = Scope & SavedViewIdentity;
  const gt = useGT();
  const messages = useMessages();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const views: ReadonlyArray<View> = AsyncResult.isSuccess(preferences)
    ? (read(preferences.value) ?? EMPTY_SAVED_VIEWS)
    : EMPTY_SAVED_VIEWS;
  const [selectedId, setSelectedId] = useState<string | null | false>(null);
  const [busy, setBusy] = useState(false);
  const { view: selectedView, modified } = savedViewSelection(views, selectedId, (view) =>
    matches(view, scope),
  );
  if (selectedId !== false && (selectedView?.id ?? null) !== selectedId) {
    setSelectedId(selectedView?.id ?? null);
  }

  // These avoid `finally`, which the React Compiler cannot lower; every path clears `busy`.
  async function applyView(view: View) {
    setBusy(true);
    try {
      await onApply(view);
      setSelectedId(view.id);
    } catch {
      Dialog.alert(
        gt`${select(
          { list },
          {
            pullRequest: "Could not apply PR view",
            other: "Could not apply issue view",
          },
        )}`,
        gt`The device could not save your filters. Try again.`,
      );
    }
    setBusy(false);
  }

  async function persist(transform: (current: ReadonlyArray<View>) => ReadonlyArray<View>) {
    setBusy(true);
    const saved =
      (
        await savePreferences({
          transform: (current) => write(transform(read(current) ?? EMPTY_SAVED_VIEWS)),
        })
      )._tag === "Success";
    if (!saved) {
      Dialog.alert(
        gt`${select(
          { list },
          {
            pullRequest: "Could not save PR views",
            other: "Could not save issue views",
          },
        )}`,
        gt`The device could not save your views. Try again.`,
      );
    }
    setBusy(false);
    return saved;
  }

  function editName(view?: View) {
    Dialog.prompt({
      title: view
        ? gt`${select(
            { list },
            {
              pullRequest: "Rename PR view",
              other: "Rename issue view",
            },
          )}`
        : gt`${select(
            { list },
            {
              pullRequest: "Save PR view",
              other: "Save issue view",
            },
          )}`,
      initialValue: view?.name ?? suggestedName,
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const error = savedViewNameError(value, views, view?.id, messages);
        if (error) {
          Dialog.alert(gt`Could not save view`, error);
          return;
        }
        const id = view?.id ?? uuidv4();
        const name = value.trim();
        void persist((current) =>
          view
            ? current.map((item) => (item.id === view.id ? { ...item, name } : item))
            : [...current, { ...scope, id, name }],
        ).then((saved) => {
          if (saved) setSelectedId(id);
        });
      },
    });
  }

  const actions: MenuProps["actions"] = [
    ...views.map((view) => ({
      id: `apply:${view.id}`,
      title: view.name,
      state: selectedView?.id === view.id && !modified ? ("on" as const) : ("off" as const),
    })),
    ...(selectedView && onClear ? [{ id: "clear", title: gt`Clear view` }] : []),
    { id: "save", title: gt`Save current view…` },
    ...(selectedView
      ? [
          ...(modified ? [{ id: "update", title: gt`Update saved view` }] : []),
          { id: "rename", title: gt`Rename view…` },
          { id: "delete", title: gt`Delete view`, attributes: { destructive: true } },
        ]
      : []),
  ];

  return (
    <ListFilterMenu
      label={
        selectedView
          ? `${selectedView.name}${modified ? " *" : ""}`
          : gt({ context: "saved filter views menu" })`Views`
      }
      active={selectedView !== undefined}
      accessibilityLabel={gt`${select(
        { list },
        {
          pullRequest: "Saved pull request views",
          other: "Saved issue views",
        },
      )}`}
      actions={actions.map((action) => ({
        ...action,
        attributes: { ...action.attributes, disabled: !ready || busy },
      }))}
      onSelect={(id) => {
        if (!ready || busy) return;
        const view = views.find((item) => `apply:${item.id}` === id);
        if (view) {
          void applyView(view);
          return;
        }
        if (id === "clear" && selectedView && onClear) {
          setSelectedId(false);
          onClear();
        } else if (id === "save") editName();
        else if (id === "rename" && selectedView) editName(selectedView);
        else if (id === "update" && selectedView)
          void persist((current) =>
            current.map((item) => (item.id === selectedView.id ? { ...item, ...scope } : item)),
          );
        else if (id === "delete" && selectedView)
          void persist((current) => current.filter((item) => item.id !== selectedView.id)).then(
            (saved) => {
              if (saved) setSelectedId(null);
            },
          );
      }}
    />
  );
}
