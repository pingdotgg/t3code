import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { pullRequestPath, pullRequestTab } from "./panelSurface.ts";
import { rightPanelChangeAtom, rightPanelKeyOf, savedFrontTab } from "./rightPanelStore.ts";

type ThreadRef = { readonly environmentId: string; readonly threadId: string };

/** The kind of tab in front of a thread's right panel, as saved now. */
export const rightPanelFrontKind = (thread: ThreadRef): Effect.Effect<string | null> =>
  Effect.sync(() => savedFrontTab(thread)?.kind ?? null);

/**
 * A thread's right panel saved with the pull request in front on its Guide, as apps/web's
 * openPullRequest leaves a draft it opens for a guide ask.
 */
export const savePullRequestGuidePanel = (
  thread: ThreadRef,
  link: Parameters<typeof pullRequestPath>[0],
  projectId: string,
) =>
  Effect.map(AtomRegistry.AtomRegistry, (registry) => {
    const tab = pullRequestTab(link, projectId);
    registry.set(rightPanelChangeAtom, {
      _tag: "SetTabs",
      key: rightPanelKeyOf(thread),
      surfaces: [
        {
          id: tab.id,
          kind: "pull-request",
          path: pullRequestPath({ ...link, projectId: link.projectId ?? projectId }),
          revealLine: 0,
          detailTab: "guide",
        },
      ],
      activeId: tab.id,
      keepConversations: false,
    });
  });
