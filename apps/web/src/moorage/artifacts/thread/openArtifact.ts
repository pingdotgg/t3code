/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { DragEvent } from "react";

import { resolveAssetUrl } from "~/assets/assetUrls";
import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { openExpandedImagePreview } from "~/components/chat/ExpandedImageDialog";
import type { ExpandedImageItem } from "~/components/chat/ExpandedImagePreview";
import { toastManager } from "~/components/ui/toast";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { moorageSurface } from "../../panel/surface";
import { lastScopeSlug } from "../../products/store";
import type { Scene } from "../sample";
import { artifactReference } from "./reference";
import { isPicture, type ThreadArtifact } from "./threadArtifacts";

const SCENES = import.meta.glob<string>("../files/*.svg", {
  query: "?url",
  import: "default",
  eager: true,
});
const sceneUrl = (scene: Scene) => SCENES[`../files/${scene}.svg`] ?? null;

/** Opens an artifact beside its thread, in the place of the one that is open. */
export function openThreadArtifact(threadRef: ScopedThreadRef, artifact: ThreadArtifact) {
  const store = useRightPanelStore.getState();
  const open = selectThreadRightPanelState(store.byThreadKey, threadRef).surfaces.find(
    (surface) => surface.kind === "moorage" && surface.view === "artifact",
  );
  store.openMoorage(threadRef, moorageSurface("artifact", artifact.key, artifact.title), open?.id);
}

/** Opens the list of what a thread holds, beside it. */
export function openThreadArtifacts(threadRef: ScopedThreadRef) {
  useRightPanelStore
    .getState()
    .openMoorage(threadRef, moorageSurface("artifacts", "thread", "Artifacts"));
}

/** The Artifacts page with only what one thread holds. */
export const threadArtifactsPage = (threadRef: ScopedThreadRef) =>
  ({
    to: "/products/$projectSlug",
    params: { projectSlug: lastScopeSlug() },
    search: { view: "artifacts", thread: threadRef.threadId },
  }) as const;

/** An address that loads an artifact's file now. */
export function useArtifactUrl() {
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  return async ({ file, scene }: ThreadArtifact): Promise<string | null> => {
    if (file === undefined) return sceneUrl(scene);
    const connection = readPreparedConnection(file.environmentId);
    const result = await createUrl({
      environmentId: file.environmentId,
      input: { resource: file.resource },
    });
    return connection && result._tag === "Success"
      ? resolveAssetUrl(connection.httpBaseUrl, result.value.relativeUrl)
      : null;
  };
}

/** Opens one picture in T3 Code's viewer, whose arrows walk through all of them. */
export function useOpenPicture(threadRef: ScopedThreadRef) {
  const urlOf = useArtifactUrl();
  return async (artifact: ThreadArtifact, artifacts: ReadonlyArray<ThreadArtifact>) => {
    const pictures = await Promise.all(
      artifacts.filter(isPicture).map(async (entry) => ({ entry, src: await urlOf(entry) })),
    );
    const shown = pictures.filter(({ src }) => src !== null);
    const index = shown.findIndex(({ entry }) => entry.key === artifact.key);
    if (index < 0) {
      toastManager.add({ type: "error", title: "Could not open this picture" });
      return;
    }
    openExpandedImagePreview(scopedThreadKey(threadRef), {
      index,
      images: shown.map(({ entry: { file, title }, src }): ExpandedImageItem => {
        if (file === undefined) return { src, name: title };
        const { environmentId, resource, name, mimeType } = file;
        return {
          src,
          name: title,
          mimeType,
          actionsSource: { kind: "image", name, src, asset: { environmentId, resource } },
        };
      }),
    });
  };
}

/** Lets an artifact be dropped on the message box, the way a file from the tree is. */
export const dragArtifact = (artifact: ThreadArtifact) => ({
  draggable: true,
  onDragStart: (event: DragEvent) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(COMPOSER_MENTION_DRAG_TYPE, artifactReference(artifact));
  },
});
