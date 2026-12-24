import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type PullRequestRefArgs, pullRequestRefKey } from "./pullRequestRef.ts";

// For the page's life only, as apps/web's: switching threads unmounts the panel, and its tabs come
// back scrolled as they were left, the Timeline's conversations open or shut as they were.
const openGroups = new Map<string, ReadonlyArray<string>>();
const scrollTops = new Map<string, number>();

export const timelineKey = (reference: PullRequestRefArgs) => pullRequestRefKey(reference);

export const savedTimelineGroups = (reference: PullRequestRefArgs): ReadonlyArray<string> =>
  openGroups.get(timelineKey(reference)) ?? [];

export const RememberTimelineGroups = Command.make(
  "RememberPullRequestTimelineGroups",
  { args: { key: Schema.String, open: Schema.Array(Schema.String) } },
  ({ key, open }) =>
    Effect.sync(() => {
      openGroups.set(key, open);
      return Component.noop;
    }),
);

const STOP_RESTORING = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * apps/web's tab scroll restore: a tab's scroller records where the user leaves it and, when it
 * mounts again, holds that position while the rows grow into it, until the user scrolls.
 */
export const KeepTabScroll = Mount.make(
  "KeepPullRequestTabScroll",
  { args: { key: Schema.String, restore: Schema.optional(Schema.Boolean) } },
  (node: HTMLElement, { key, restore }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        // A link being revealed places the tab itself.
        const saved = restore === false ? 0 : (scrollTops.get(key) ?? 0);
        let restoring = saved > 0;
        const place = () => {
          if (!restoring) return;
          node.scrollTop = saved;
          if (Math.abs(node.scrollTop - saved) <= 1) restoring = false;
        };
        const stop = () => {
          restoring = false;
        };
        const onScroll = () => {
          if (restoring) return;
          if (node.scrollTop === 0) scrollTops.delete(key);
          else scrollTops.set(key, node.scrollTop);
        };
        const observer =
          typeof ResizeObserver === "undefined" || !restoring ? null : new ResizeObserver(place);
        for (const child of Array.from(node.children)) observer?.observe(child);
        node.addEventListener("scroll", onScroll, { passive: true });
        for (const type of STOP_RESTORING) node.addEventListener(type, stop, { passive: true });
        place();
        return () => {
          observer?.disconnect();
          node.removeEventListener("scroll", onScroll);
          for (const type of STOP_RESTORING) node.removeEventListener(type, stop);
        };
      }),
      (release) => Effect.sync(release),
    ).pipe(Effect.as(Component.noop)),
);
