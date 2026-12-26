import { isMarkdownFilePath } from "@t3tools/shared/filePreview";
import { fileBasename } from "@t3tools/shared/path";
import type { StackNavigationProp } from "nitro-ui-navigation";

import type { DetailRoutes } from "../../routes.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import type { ThreadInspectorPreviewTarget } from "../thread/threadInspectorContext.ts";

export type OpenInspector = ((target: ThreadInspectorPreviewTarget) => void) | null;
export function openMarkdown(
  navigation: StackNavigationProp<DetailRoutes>,
  document: DetailRoutes["ThreadMarkdown"],
  openInspector: OpenInspector,
) {
  if (appAtomRegistry.get(preferencesAtom).markdownOpenMode === "dialog") {
    navigation.push("ThreadMarkdown", document);
    return true;
  }
  if (!openInspector) return false;
  const title = "attachment" in document ? document.attachment.name : fileBasename(document.path);
  openInspector({ type: "markdown", document, title });
  return true;
}

export function openThreadFile(
  navigation: StackNavigationProp<DetailRoutes>,
  params: DetailRoutes["ThreadFile"],
  openInspector: OpenInspector = null,
) {
  if (
    params.line === undefined &&
    isMarkdownFilePath(params.path) &&
    openMarkdown(navigation, params, openInspector)
  )
    return;
  navigation.push("ThreadFile", params);
}
