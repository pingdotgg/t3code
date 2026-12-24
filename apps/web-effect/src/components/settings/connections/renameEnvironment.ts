import type * as Html from "effect/ui/html/Html";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { ENVIRONMENT_NAME_MAX_LENGTH } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { grantsScope } from "../../../queries/settings/GetSessionGrants.ts";
import { Button, Dialog, Input, Label } from "../../../ui/index.ts";
import type { SessionGrantsResult } from "./connectionsData.ts";

/** What apps/web's RenameEnvironmentDialog reads about the environment it renames. */
export interface RenameTarget {
  /** The name the server reports, which every device shows. */
  readonly label: string;
  readonly connected: boolean;
  /** The server accepts `environmentName`; unknown (null) while its config has not arrived. */
  readonly renamable: boolean | null;
  /** Undefined or null while not yet read. */
  readonly grants: SessionGrantsResult | null | undefined;
}

/** apps/web's reason the dialog cannot rename, or null when it can. */
export const renameBlocked = (target: RenameTarget, m: M): string | null =>
  !target.connected || target.renamable === null
    ? m(msg("Connect to this environment to rename it."))
    : !target.renamable
      ? m(msg("Update T3 Code on this environment to rename it."))
      : target.grants != null && !grantsScope(target.grants, AuthSettingsWriteScope)
        ? m(msg("Your session on this environment cannot change its settings."))
        : null;

/** The name the field shows: the draft once edited, else the live name. */
export const renameValue = (draft: string | null, target: RenameTarget) => draft ?? target.label;

/** Whether Save may run; an empty name gives the environment its machine's name. */
export const canSaveRename = (draft: string | null, target: RenameTarget, m: M) => {
  const trimmed = renameValue(draft, target).trim();
  return (
    renameBlocked(target, m) === null &&
    trimmed !== target.label &&
    trimmed.length <= ENVIRONMENT_NAME_MAX_LENGTH
  );
};

/** apps/web's RenameEnvironmentDialog: renames the environment on its server for every device. */
export const RenameEnvironmentDialog = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly target: RenameTarget;
    readonly draft: string | null;
    readonly saving: boolean;
    readonly onChange: (value: string) => Msg;
    readonly onSave: Msg;
    readonly onClose: Msg;
  },
  m: M,
) => {
  const { target, saving } = options;
  const blocked = renameBlocked(target, m);
  return Dialog.Root(h, {
    key: "rename-environment",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => options.onClose }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          h.form
            .class("flex min-h-0 flex-col")
            .on("submit", () => options.onSave)
            .children(
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg("Rename environment"))),
              ),
              Dialog.Panel(h).children(
                h.div.class("grid gap-1.5").children(
                  Label(h)
                    .attr("for", "environment-label")
                    .children(m(msg("Name"))),
                  Input(h, {
                    value: renameValue(options.draft, target),
                    disabled: saving || blocked !== null,
                    onUpdate: options.onChange,
                  })
                    .attr("id", "environment-label")
                    .attr("dir", "auto")
                    .attr("placeholder", m(msg("Machine name")))
                    .attr("maxlength", String(ENVIRONMENT_NAME_MAX_LENGTH))
                    .attr("autofocus", ""),
                  blocked === null
                    ? null
                    : h.p.class("text-sm text-muted-foreground").children(blocked),
                ),
              ),
              Dialog.Footer(h).children(
                Button(h, { variant: "outline", onPress: options.onClose }).children(
                  m(msg("Cancel")),
                ),
                Button(h, {
                  type: "submit",
                  disabled: saving || !canSaveRename(options.draft, target, m),
                }).children(saving ? m(msg("Saving…")) : m(msg("Save"))),
              ),
            ),
        ],
      }),
  });
};
