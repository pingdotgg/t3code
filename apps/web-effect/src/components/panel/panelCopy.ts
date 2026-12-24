import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { M } from "gt-i18n";

import { panelCopyTarget, type PanelCopy } from "../../lib/copyReference.ts";
import { type DiffSelection, isTurnScope, readDiffSelection } from "./diffSelection.ts";
import { savedPanelIn } from "./rightPanelStore.ts";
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
    /** The Diff tab's kept selection (`readDiffSelection`), for a diff tab. */
    readonly diffSelection?: Pick<DiffSelection, "scope" | "file"> | null | undefined;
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
      const selection = context.diffSelection ?? null;
      const scope = selection?.scope ?? "";
      // apps/web: a file picked inside a turn's diff copies its path.
      if (isTurnScope(scope) && selection?.file !== undefined && selection.file.trim() !== "") {
        return target({ kind: "file", path: selection.file, attachment: false });
      }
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

/** The Diff tab's kept selection for a thread; none for a folder without one. */
export const keptDiffSelection = (environmentId: EnvironmentId, threadId: string) =>
  threadId === "" ? null : readDiffSelection({ environmentId, threadId: ThreadId.make(threadId) });

/** The tab in front of a thread's right panel, as the right-panel store saves it. */
export const rightPanelFrontSurface = (
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
): PanelSurface | null => {
  const saved = savedPanelIn(store, threadKey);
  return saved?.surfaces.find((surface) => surface.id === saved.activeId) ?? null;
};
