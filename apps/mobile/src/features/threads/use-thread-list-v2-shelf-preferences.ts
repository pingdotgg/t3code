import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { authorShelfKey, resolveTeamPeople, TOGETHER_AUTHOR_SHELF } from "./messageAuthors";

export function useThreadListV2ShelfPreferences() {
  const gt = useGT();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const snoozedShelfExpanded =
    loaded && preferencesResult.value.threadListSnoozedShelfExpanded === true;
  const settledShelfExpanded =
    loaded && preferencesResult.value.threadListSettledShelfExpanded === true;
  const workingShelfEnabled = loaded && preferencesResult.value.workingShelfEnabled !== false;
  const workingShelfExpanded =
    loaded && preferencesResult.value.threadListWorkingShelfExpanded === true;

  const people = loaded ? resolveTeamPeople(preferencesResult.value).join("\n") : "";
  const authorShelves = useMemo(() => {
    const names = people === "" ? [] : people.split("\n");
    return [
      ...names.map((name) => ({ key: authorShelfKey(name), label: name })),
      ...(names.length > 1
        ? [
            {
              key: TOGETHER_AUTHOR_SHELF,
              label: gt("Together", {
                $context: "thread list section of threads several people wrote in",
              }),
            },
          ]
        : []),
    ];
  }, [gt, people]);
  const collapsed = loaded ? (preferencesResult.value.threadListCollapsedAuthorShelves ?? []) : [];
  const collapsedKey = collapsed.join("\n");
  const collapsedAuthorShelves = useMemo(
    () => new Set(collapsedKey === "" ? [] : collapsedKey.split("\n")),
    [collapsedKey],
  );

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleSnoozedShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
      }),
    });
  };
  const toggleSettledShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
      }),
    });
  };
  const toggleWorkingShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded !== true,
      }),
    });
  };

  const toggleAuthorShelf = (key: string) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => {
        const shelves = current.threadListCollapsedAuthorShelves ?? [];
        return {
          threadListCollapsedAuthorShelves: shelves.includes(key)
            ? shelves.filter((shelf) => shelf !== key)
            : [...shelves, key],
        };
      },
    });
  };

  return {
    loaded,
    authorShelves,
    collapsedAuthorShelves,
    toggleAuthorShelf,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
  } as const;
}
