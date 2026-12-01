import {
  type EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
  ThreadTag,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isThreadTag = Schema.is(ThreadTag);

type TagSettings = Pick<ServerSettings, "hiddenThreadTags" | "hideTaggedThreads">;

export interface HiddenThreadTagsTarget {
  readonly environmentId: EnvironmentId;
  readonly settings: TagSettings;
}

export type HiddenThreadTagCheck =
  | { readonly _tag: "valid"; readonly tag: string }
  | { readonly _tag: "empty" }
  | { readonly _tag: "invalid" }
  | { readonly _tag: "duplicate"; readonly tag: string };

/** Trimmed, non-empty and unique, the way the thread filter reads them. */
export function normalizeHiddenThreadTags(tags: ReadonlyArray<string>): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter((tag) => tag !== ""))];
}

/** Checks typed text as a tag for a hidden-tags list. */
export function checkHiddenThreadTag(
  text: string,
  tags: ReadonlyArray<string>,
): HiddenThreadTagCheck {
  const tag = text.trim();
  if (tag === "") return { _tag: "empty" };
  if (!isThreadTag(tag)) return { _tag: "invalid" };
  return normalizeHiddenThreadTags(tags).includes(tag)
    ? { _tag: "duplicate", tag }
    : { _tag: "valid", tag };
}

/** Every tag any of the environments hides, in first-seen order. */
export function hiddenThreadTagsUnion(targets: ReadonlyArray<HiddenThreadTagsTarget>): string[] {
  return normalizeHiddenThreadTags(targets.flatMap((target) => target.settings.hiddenThreadTags));
}

/** Whether the tag filter hides anything there: it is on and has a tag. */
export function hidesTaggedThreads(settings: TagSettings): boolean {
  return (
    settings.hideTaggedThreads && normalizeHiddenThreadTags(settings.hiddenThreadTags).length > 0
  );
}

export interface HiddenThreadTagWrite {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

export type HiddenThreadTagChange =
  | { readonly type: "add"; readonly tag: string }
  | { readonly type: "remove"; readonly tag: string }
  | { readonly type: "hide"; readonly hide: boolean };

/**
 * One patch per environment the change touches. Each keeps its own list, so adding or removing
 * a tag in a selection of environments never copies one environment's other tags to the rest.
 */
export function planHiddenThreadTagWrites(
  targets: ReadonlyArray<HiddenThreadTagsTarget>,
  change: HiddenThreadTagChange,
): Array<HiddenThreadTagWrite> {
  return targets.flatMap((target): Array<HiddenThreadTagWrite> => {
    const tags = normalizeHiddenThreadTags(target.settings.hiddenThreadTags);
    switch (change.type) {
      case "add":
        return tags.includes(change.tag)
          ? []
          : [
              {
                environmentId: target.environmentId,
                patch: { hiddenThreadTags: [...tags, change.tag] },
              },
            ];
      case "remove":
        return tags.includes(change.tag)
          ? [
              {
                environmentId: target.environmentId,
                patch: { hiddenThreadTags: tags.filter((tag) => tag !== change.tag) },
              },
            ]
          : [];
      case "hide":
        return target.settings.hideTaggedThreads === change.hide
          ? []
          : [{ environmentId: target.environmentId, patch: { hideTaggedThreads: change.hide } }];
    }
  });
}
