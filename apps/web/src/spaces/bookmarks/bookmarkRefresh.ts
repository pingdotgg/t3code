import { msg } from "gt-react";
import type { Editor } from "@tiptap/core";
import {
  SPACE_BOOKMARK_LIMITS,
  clipUtf16,
  isSpaceBookmarkUrl,
  type SpaceBlock,
  type SpaceBlockId,
  type SpaceBookmarkPreviewResult,
} from "@t2code/contracts/spaces";
import { isSpaceBookmarkBlock } from "@t2code/client-runtime/spaces";

import { m } from "~/i18n/messages";
import { toastManager } from "~/components/ui/toast";
import type { SpaceEditorAdapter } from "../adapter";
import { entries } from "../adapterModel";
import { setBookmarkPending, type SpaceBookmarkPreview } from "./bookmarkPreview";

/** The address a person typed as an http or https URL, or null; a bare host gets https. */
export function bookmarkUrl(text: string): string | null {
  const trimmed = text.trim();
  const url = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return trimmed !== "" &&
    url.length <= SPACE_BOOKMARK_LIMITS.maxUrlChars &&
    isSpaceBookmarkUrl(url)
    ? url
    : null;
}

function withPreview(url: string, result: Extract<SpaceBookmarkPreviewResult, { status: "ok" }>) {
  const { maxTitleChars, maxDescriptionChars, maxSiteNameChars } = SPACE_BOOKMARK_LIMITS;
  return {
    url,
    ...(result.title ? { title: clipUtf16(result.title, maxTitleChars) } : {}),
    ...(result.description
      ? { description: clipUtf16(result.description, maxDescriptionChars) }
      : {}),
    ...(result.siteName ? { siteName: clipUtf16(result.siteName, maxSiteNameChars) } : {}),
  };
}

/**
 * Asks for a preview of bookmark `id` and writes it into the card if the card is unchanged when
 * the answer arrives. `announce` reports an unavailable preview, which an insert keeps quiet.
 */
export async function fillBookmarkPreview(
  editor: Editor,
  adapter: SpaceEditorAdapter,
  id: SpaceBlockId,
  preview: SpaceBookmarkPreview,
  announce = false,
) {
  const current = () => entries(editor.state.doc).find((item) => item.block.id === id)?.block;
  const started: SpaceBlock | undefined = current();
  if (!started || !isSpaceBookmarkBlock(started)) return;
  setBookmarkPending(id, true);
  const result = await preview(started.content.url).catch(() => null);
  setBookmarkPending(id, false);
  if (editor.isDestroyed) return;
  if (result?.status === "ok")
    adapter.updateAtomContent(
      id,
      started.content,
      withPreview(started.content.url, result),
    )(editor.state, editor.view.dispatch);
  else if (announce)
    toastManager.add({ type: "info", title: m(msg("No preview is available for this link")) });
}
