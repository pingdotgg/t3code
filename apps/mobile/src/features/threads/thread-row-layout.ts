import { useAtomValue } from "@effect/atom-react";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  removeSidebarRowItem,
  resolveSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { mobilePreferencesAtom } from "../../state/preferences";

const EMPTY_LAYOUT = {};

function withoutStraySpacers(tokens: ReadonlyArray<SidebarRowToken>): SidebarRowToken[] {
  const kept: SidebarRowToken[] = [];
  for (const token of tokens) {
    if (token.id === "spacer" && (kept.length === 0 || kept.at(-1)?.id === "spacer")) continue;
    kept.push(token);
  }
  while (kept.at(-1)?.id === "spacer") kept.pop();
  return kept;
}

function useStoredThreadRowLayout() {
  return useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadRowLayout ?? EMPTY_LAYOUT)
      : EMPTY_LAYOUT,
  );
}

/** The thread list card layout saved on this device, resolved against mobile's defaults. */
export function useThreadRowLayout() {
  const stored = useStoredThreadRowLayout();
  // The thread list does not track terminals, and the project icon belongs to the folder header.
  return useMemo(
    () =>
      withoutSidebarRowItem(
        removeSidebarRowItem(
          resolveSidebarRowLayout(stored, MOBILE_DEFAULT_STORED_LAYOUT),
          "projectIcon",
        ),
        "terminals",
      ),
    [stored],
  );
}

/**
 * A folder row reads the same saved lines as a card. A thread with no branch or pull request
 * leaves their items out, and an empty line folds instead of holding a blank row.
 */
export function withoutMissingFolderRowItems(
  layout: SidebarRowLayout,
  input: { readonly hasBranch: boolean; readonly hasPullRequest: boolean },
): SidebarRowLayout {
  const keep = (token: SidebarRowToken) =>
    (token.id !== "branch" || input.hasBranch) &&
    (token.id !== "pullRequest" || input.hasPullRequest);
  const shape = (tokens: ReadonlyArray<SidebarRowToken>) =>
    withoutStraySpacers(tokens.filter(keep));
  return {
    ...layout,
    top: shape(layout.top),
    middle: shape(layout.middle),
    bottom: shape(layout.bottom),
    keepLines: [],
  };
}
