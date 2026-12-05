import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts";
import {
  type SourceControlDefinition,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
} from "@t3tools/client-runtime/source-control-clients";

import { msg } from "gt-react";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m, type MessageResolver } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";

import { toastManager } from "../ui/toast";

export type PullRequestLinkContextMenuAction = "copy-link" | "open-external" | `filter:${number}`;

/** A list filter offered from a row's own values, such as its repository or a label. */
export interface RowFilterAction {
  readonly label: string;
  readonly apply: () => void;
}

export const openOnHostLabel = (
  host: SourceControlDefinition,
  resolve: MessageResolver = m,
): string =>
  host === UNKNOWN_SOURCE_CONTROL_CLIENT
    ? resolve(msg("Open on host"))
    : resolve(msg`Open on ${{ host: host.label }}`);

export function pullRequestLinkContextMenuItems(
  openLabel: string,
  filters: ReadonlyArray<RowFilterAction> = [],
): readonly ContextMenuItem<PullRequestLinkContextMenuAction>[] {
  return [
    { id: "copy-link", label: m(msg("Copy link")), icon: "copy" },
    { id: "open-external", label: openLabel },
    ...filters.map((filter, index) => ({
      id: `filter:${index}` as const,
      label: filter.label,
      ...(index === 0 ? { separatorBefore: true } : {}),
    })),
  ];
}

export async function showPullRequestLinkContextMenu({
  url,
  openLabel,
  position,
  source,
  filters = [],
}: {
  readonly url: string;
  readonly filters?: ReadonlyArray<RowFilterAction>;
  readonly openLabel: string;
  readonly position: { readonly x: number; readonly y: number };
  readonly source: ContextMenuSource;
}): Promise<void> {
  const api = readLocalApi();
  if (!api) return;
  let action: PullRequestLinkContextMenuAction | null = null;
  try {
    action = await api.contextMenu.show(
      pullRequestLinkContextMenuItems(openLabel, filters),
      position,
      source,
    );
  } catch {
    return;
  }
  if (action?.startsWith("filter:")) {
    filters[Number(action.slice("filter:".length))]?.apply();
    return;
  }
  try {
    if (action === "copy-link")
      await writeTextToClipboard(url, {
        target: "link",
        unavailableMessage: msg("Clipboard API is unavailable while copying link."),
        failureMessage: msg("Failed to copy link to the clipboard."),
      });
    else if (action === "open-external") await api.shell.openExternal(url);
  } catch {
    toastManager.add({
      type: "error",
      title:
        action === "copy-link"
          ? m(msg("Could not copy the link"))
          : m(msg("Could not open the link")),
    });
  }
}
