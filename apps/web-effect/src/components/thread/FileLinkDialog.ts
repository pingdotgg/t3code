import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Html from "effect/ui/html/Html";
import { msg, type M as Messages } from "gt-i18n";
import { PanelRight } from "lucide";

import { Button, Dialog, LucideIcon } from "../../ui/index.ts";
import { FilePreview, type FilePreviewEvents } from "../files/FilePreview.ts";

/** apps/web's FilePreviewDialog: a chat file link, read over the conversation. */
export const FileLinkDialog = <M>(
  h: Html.H<M>,
  m: Messages,
  input: {
    readonly file: { readonly path: string; readonly line: number; readonly reveal: number };
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly projectName: string;
    readonly theme: "dark" | "light";
    readonly editor: "cursor" | "vscode" | "zed";
    readonly onClose: () => M;
    readonly openInPanel: M;
    readonly onEvent: (event: FilePreviewEvents) => M | undefined;
  },
) =>
  Dialog.Root(h, {
    key: "file-link-dialog",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: input.onClose }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "5xl",
        resolve: m,
        children: [
          h.div.class("flex h-[min(85dvh,56rem)] min-h-0 flex-col overflow-hidden").children(
            dialog.title(h.h2).class("sr-only").attr("dir", "ltr").children(input.file.path),
            h.div
              .class("flex shrink-0 justify-end py-2 pe-10")
              .children(
                Button(h, { variant: "ghost", size: "xs", onPress: input.openInPanel }).children(
                  LucideIcon(h, PanelRight),
                  m(msg("Open in panel")),
                ),
              ),
            FilePreview(h, {
              key: `${input.file.path}:${input.file.reveal}`,
              props: {
                environmentId: input.environmentId,
                cwd: input.cwd,
                projectName: input.projectName,
                relativePath: input.file.path,
                theme: input.theme,
                editor: input.editor,
                revealLine: input.file.line,
                explorerOpen: false,
                commentable: true,
                threadId: input.threadId,
                dialog: true,
              },
              onEmit: input.onEvent,
            }),
          ),
        ],
      }),
  });
