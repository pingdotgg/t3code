import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { SpaceGroupBucket, SpaceKnownDatabaseProperty } from "@t2code/contracts/spaces";

import type { OptionHint } from "./format.ts";

const STATUS_GROUP_COLOR: Record<string, string> = {
  todo: "gray",
  in_progress: "blue",
  complete: "green",
};

const STATUS_GROUP_LABEL: Record<string, string> = {
  todo: msg("To-do"),
  in_progress: msg("In progress"),
  complete: msg("Complete"),
};

export interface GroupLabel {
  readonly text: string;
  /** Set for option groups: rendered as a chip. */
  readonly color?: string;
}

/** What a group header shows: the option chip, the status group, or the server's label. */
export function groupLabel(
  bucket: Pick<SpaceGroupBucket, "key" | "label">,
  known: SpaceKnownDatabaseProperty | null,
  propertyName: string,
  optionHint: OptionHint,
  resolve: M = mFallback,
): GroupLabel {
  const key = bucket.key as { kind: string } & Record<string, unknown>;
  switch (key.kind) {
    case "empty":
      return { text: resolve(msg`No ${{ propertyName }}`) };
    case "option": {
      const id = String(key.optionId);
      const option =
        known?.type === "select" || known?.type === "multi_select" || known?.type === "status"
          ? known.config.options.find((entry) => entry.id === id)
          : undefined;
      const hint = option === undefined ? optionHint(known?.id ?? "", id) : undefined;
      return {
        text: option?.name ?? hint?.name ?? bucket.label ?? resolve(msg("Option")),
        color: option?.color ?? hint?.color ?? "default",
      };
    }
    case "status_group": {
      const group = String(key.group);
      const color = STATUS_GROUP_COLOR[group];
      return {
        text: STATUS_GROUP_LABEL[group]
          ? resolve(STATUS_GROUP_LABEL[group])
          : (bucket.label ?? group),
        ...(color === undefined ? {} : { color }),
      };
    }
    case "checkbox":
      return { text: key.value === true ? resolve(msg("Checked")) : resolve(msg("Unchecked")) };
    case "text":
      return { text: bucket.label ?? String(key.value) };
    case "date":
      return { text: bucket.label ?? String(key.start) };
    case "number_range":
      return {
        text:
          bucket.label ??
          resolve(msg`${{ start: String(key.start) }} to ${{ end: String(key.end) }}`),
      };
    default:
      return { text: bucket.label ?? resolve(msg("Group")) };
  }
}
