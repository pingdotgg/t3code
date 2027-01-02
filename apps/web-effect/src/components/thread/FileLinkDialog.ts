import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import { msg, type M as Messages } from "gt-i18n";
import { PanelRight } from "lucide";

import { resolveShortcutCommand } from "../../lib/keybindings.ts";
import { Button, Dialog, LucideIcon } from "../../ui/index.ts";
import { FILE_PREVIEW_DIALOG_ID } from "../app/workspaceFocus.ts";
import { FilePreview, type FilePreviewEvents } from "../files/FilePreview.ts";

/**
 * apps/web's passFindToCode: focus starts on the dialog, and only a key press opens the code's
 * search, so the app's Find key pressed anywhere else in the dialog is handed to the code.
 */
export const PassFindToCode = Mount.make(
  "FileLinkDialogFind",
  { args: { keybindings: ResolvedKeybindingsConfig } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      let keybindings = initial.keybindings;
      const popup = node.closest<HTMLElement>('[data-slot="dialog-popup"]') ?? node;
      const onKeyDown = (event: KeyboardEvent) => {
        const viewer = popup.querySelector("diffs-container");
        const code = viewer?.shadowRoot?.querySelector("[data-content]");
        const target = event.target;
        if (!code || !(target instanceof Node) || !popup.contains(target)) return;
        if (viewer?.contains(target) || event.defaultPrevented || event.isComposing) return;
        const press = {
          key: event.key,
          code: event.code,
          meta: event.metaKey,
          ctrl: event.ctrlKey,
          shift: event.shiftKey,
          alt: event.altKey,
        };
        const context = { previewFocus: true };
        if (resolveShortcutCommand(press, { keybindings, context }) !== "preview.find") return;
        // The code answers only its own Find key.
        const mod = isMacPlatform(navigator.platform) ? "metaKey" : "ctrlKey";
        const find = { key: "f", [mod]: true, cancelable: true, composed: true };
        if (!code.dispatchEvent(new KeyboardEvent("keydown", find))) event.preventDefault();
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => popup.addEventListener("keydown", onKeyDown)),
        () => Effect.sync(() => popup.removeEventListener("keydown", onKeyDown)),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          keybindings = next.keybindings;
        }),
      ).pipe(Effect.forkScoped);
      return Component.noop;
    }),
);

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
    readonly keybindings: ResolvedKeybindingsConfig;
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
          h.div
            .attr("id", FILE_PREVIEW_DIALOG_ID)
            .class("flex h-[min(85dvh,56rem)] min-h-0 flex-col overflow-hidden")
            .onMount(PassFindToCode({ keybindings: input.keybindings }))
            .children(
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
