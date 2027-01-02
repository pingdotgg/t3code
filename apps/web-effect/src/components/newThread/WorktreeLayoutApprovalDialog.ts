import { WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import type * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

import { Button, Dialog } from "../../ui/index.ts";

/** The question on screen; closing keeps it with `open: false`, so the closing dialog keeps its text. */
export const LayoutApproval = Schema.Struct({
  open: Schema.Boolean,
  projectTitle: Schema.String,
  /** The commands that need approval, with the exact text that will be approved. */
  commands: Schema.Array(WorktreeLayoutCommand),
});
export type LayoutApproval = typeof LayoutApproval.Type;

const COMMAND_LABELS: Record<WorktreeLayoutCommand["kind"], string> = {
  create: msg("Runs when a worktree thread starts, and when its folder is restored"),
  remove: msg("Runs when a thread's worktree is removed"),
};

/** apps/web's WorktreeLayoutApprovalDialogHost: asks before a project's own worktree commands run. */
export const WorktreeLayoutApprovalDialog = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly m: M;
    readonly state: LayoutApproval | null;
    readonly onApprove: Msg;
    readonly onCancel: Msg;
  },
) => {
  const { m, state } = options;
  const [beforeFile = "", afterFile = ""] = m(
    msg`${{ project: state?.projectTitle ?? "" }} sets up worktree threads with its own commands from ${{ file: "\u0000" }}. They run on this environment's machine with your permissions, outside any agent sandbox. You are asked again whenever their text changes.`,
  ).split("\u0000");
  return Dialog.AlertRoot(h, {
    key: "worktree-layout-approval",
    props: { open: state?.open === true },
    onEmit: Dialog.events(h, { onClose: () => options.onCancel }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        size: "lg",
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Let this project run its worktree commands?"))),
            Dialog.Description(h, dialog).children(
              beforeFile,
              h.code.children("t3.json"),
              afterFile,
            ),
            h.div.class("flex flex-col gap-3 pt-2 text-left").children(
              (state?.commands ?? []).map((command) =>
                h.div
                  .key(command.kind)
                  .class("flex min-w-0 flex-col gap-1")
                  .children(
                    h.span
                      .class("text-xs text-muted-foreground")
                      .children(m(COMMAND_LABELS[command.kind])),
                    h.pre
                      .class(
                        "max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs",
                      )
                      .children(command.command),
                  ),
              ),
            ),
          ),
          Dialog.Footer(h).children(
            Button(h, { variant: "outline", onPress: options.onCancel }).children(m(msg("Cancel"))),
            Button(h, { onPress: options.onApprove }).children(m(msg("Approve and continue"))),
          ),
        ],
      }),
  });
};
