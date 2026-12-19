import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";
import { pullRequestPath, pullRequestTab } from "./panelSurface.ts";

/** The key DiffView saves a thread's right-panel tabs under. */
export const rightPanelStorageKey = (threadId: string) => `t3code.effect.rightPanel.${threadId}`;

const SavedFront = Schema.Struct({
  surfaces: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
  activeId: Schema.String,
});

/** The kind of tab in front of a thread's right panel, as DiffView last saved it. */
export const rightPanelFrontKind = (threadId: string): Effect.Effect<string | null> =>
  Effect.map(storedJson(rightPanelStorageKey(threadId), SavedFront).get, (saved) =>
    Option.match(saved, {
      onNone: () => null,
      onSome: ({ surfaces, activeId }) =>
        surfaces.find((surface) => surface.id === activeId)?.kind ?? null,
    }),
  );

/**
 * A thread's right panel saved with the pull request in front on its Guide, as apps/web's
 * openPullRequest leaves a draft it opens for a guide ask.
 */
export const savePullRequestGuidePanel = (
  threadId: string,
  link: Parameters<typeof pullRequestPath>[0],
  projectId: string,
  environmentId: string,
) =>
  storedJson(
    rightPanelStorageKey(threadId),
    Schema.Struct({
      environmentId: Schema.String,
      surfaces: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          kind: Schema.Literal("pull-request"),
          path: Schema.String,
          revealLine: Schema.Number,
          detailTab: Schema.Literal("guide"),
        }),
      ),
      activeId: Schema.String,
    }),
  ).set({
    environmentId,
    surfaces: [
      {
        id: pullRequestTab(link, projectId).id,
        kind: "pull-request",
        path: pullRequestPath(link),
        revealLine: 0,
        detailTab: "guide",
      },
    ],
    activeId: pullRequestTab(link, projectId).id,
  });
