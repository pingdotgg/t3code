import { createHtmlRenderDocumentAtomFamily } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HTML_RENDER_ESCAPE_SCRIPT,
  HTML_RENDER_SELECTION_SCRIPT,
} from "@t3tools/shared/htmlRender";
import * as Atom from "effect/reactivity/Atom";

import { environmentSession } from "~/state/session";

import { htmlRenderCache } from "./htmlRenderCache";
import { longLivedAssetUrl } from "./longLivedAssetUrls";

export const htmlRenderDocumentAtom = createHtmlRenderDocumentAtomFamily({
  cache: htmlRenderCache,
  createUrl: longLivedAssetUrl,
  preparedConnection: environmentSession.preparedConnectionValueAtom,
});

const parseHtmlRenderBlobKey = (key: string) =>
  JSON.parse(key) as readonly [EnvironmentId, string, string, boolean];

const htmlRenderBlobUrlFamily = Atom.family((key: string) => {
  const [environmentId, attachmentId, title, fullscreen] = parseHtmlRenderBlobKey(key);
  return Atom.make((get): string | null => {
    const doc = get(htmlRenderDocumentAtom({ environmentId, attachmentId, title }));
    if (doc._tag !== "Cached") return null;
    const body = `${doc.html}${fullscreen ? HTML_RENDER_ESCAPE_SCRIPT : ""}${HTML_RENDER_SELECTION_SCRIPT}`;
    const url = URL.createObjectURL(new Blob([body], { type: "text/html;charset=utf-8" }));
    get.addFinalizer(() => URL.revokeObjectURL(url));
    return url;
  }).pipe(Atom.setIdleTTL(30_000), Atom.withLabel(`html-render-blob-url:${key}`));
});

export function htmlRenderBlobUrlAtom(target: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly title: string;
  readonly fullscreen: boolean;
}) {
  return htmlRenderBlobUrlFamily(
    JSON.stringify([target.environmentId, target.attachmentId, target.title, target.fullscreen]),
  );
}
