import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { M } from "gt-i18n";

import { panelCopyTarget, type PanelCopy } from "../../lib/copyReference.ts";
import { storedJson } from "../../lib/storage.ts";
import { storedDiffSelection } from "./diffSelection.ts";
import { rightPanelStorageKey } from "./panelFront.ts";
import { PanelSurface } from "./panelSurface.ts";

/**
 * What a right-panel tab copies with `thread.copyReference`. A pull request or issue tab copies
 * its own link, which its panel holds (`"wait"` here).
 */
export const panelSurfaceCopy = (
  surface: PanelSurface,
  context: {
    /** The preview tab's page, while it shows one. */
    readonly previewUrl: string | null;
    readonly sideChatTitle: string;
    readonly environmentId: EnvironmentId;
    readonly threadId: string;
    readonly cwd: string;
  },
  m: M,
): PanelCopy => {
  const target = (input: Parameters<typeof panelCopyTarget>[0]["surface"]) =>
    panelCopyTarget({ surface: input, workspaceRoot: context.cwd }, m);
  switch (surface.kind) {
    case "pull-request":
    case "issue":
      return "wait";
    case "preview":
      return target({ kind: "preview", url: context.previewUrl });
    case "file":
      return target({
        kind: "file",
        path: surface.path,
        attachment: surface.attachment !== undefined,
      });
    case "files":
      return target({ kind: "files" });
    case "diff": {
      const scope = Option.match(storedDiffSelection(context.threadId || context.cwd).read(), {
        onNone: () => "",
        onSome: (selection) => selection.scope,
      });
      return target({
        kind: "diff",
        commitSha: scope.startsWith("commit:") ? scope.slice("commit:".length) : null,
      });
    }
    case "thread":
      return target({
        kind: "thread",
        environmentId: context.environmentId,
        threadId: surface.path,
        title: context.sideChatTitle,
      });
    case "linked-thread":
      return target({
        kind: "thread",
        environmentId: surface.environmentId,
        threadId: surface.path,
        title: surface.title ?? surface.label,
      });
    default:
      return target({ kind: "other" });
  }
};

const SavedPanel = Schema.Struct({
  surfaces: Schema.Array(PanelSurface),
  activeId: Schema.String,
});

/** The tab in front of a thread's right panel, as DiffView last saved it. */
export const rightPanelFrontSurface = (threadId: string): PanelSurface | null =>
  Option.match(storedJson(rightPanelStorageKey(threadId), SavedPanel).read(), {
    onNone: () => null,
    onSome: ({ surfaces, activeId }) => surfaces.find((surface) => surface.id === activeId) ?? null,
  });
