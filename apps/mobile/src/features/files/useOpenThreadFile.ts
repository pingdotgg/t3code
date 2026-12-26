import { StackActions, useNavigation } from "@react-navigation/native";
import { filePreviewKind, isMarkdownFilePath } from "@t3tools/shared/filePreview";

import { appAtomRegistry } from "../../state/atom-registry";
import { markdownOpenModeAtom } from "../../state/preferences";
import { useOpenThreadInspector } from "../threads/thread-inspector-navigation";
import type { AttachmentFileRouteParams } from "./AttachmentFileScreen";

type WorkspaceFile = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly path: string[];
  readonly line?: string;
};
export type MarkdownDocument = WorkspaceFile | AttachmentFileRouteParams;
export type MarkdownPresentation = {
  readonly close: () => void;
  readonly header: { readonly onClose?: () => void };
};

function useOpenMarkdown() {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  return (document: MarkdownDocument) => {
    if (appAtomRegistry.get(markdownOpenModeAtom) === "dialog") {
      navigation.dispatch(StackActions.push("ThreadMarkdown", document));
      return true;
    }
    const { environmentId, threadId } = document;
    if (!environmentId || !threadId) return false;
    const source = { environmentId, threadId };
    return openInspector(source, { ...source, type: "markdown", document });
  };
}

export function useOpenThreadFile() {
  const navigation = useNavigation();
  const openMarkdown = useOpenMarkdown();
  return (params: WorkspaceFile, action: "navigate" | "push" | "replace" = "navigate") => {
    if (!params.line && isMarkdownFilePath(params.path.at(-1) ?? "") && openMarkdown(params))
      return;
    if (action === "navigate") navigation.navigate("ThreadFile", params);
    else navigation.dispatch(StackActions[action]("ThreadFile", params));
  };
}

export function useOpenThreadAttachment() {
  const navigation = useNavigation();
  const openMarkdown = useOpenMarkdown();
  return (params: AttachmentFileRouteParams) => {
    if (filePreviewKind(params) === "markdown" && openMarkdown(params)) return;
    navigation.navigate("ThreadAttachment", params);
  };
}
