import type * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { Button } from "../../../ui/index.ts";
import * as Dialog from "../../../ui/Dialog.ts";
import { ServerUpdateErrorText } from "../../settings/connections/ServerUpdate.ts";
import type { UpdateEverythingRow } from "../../../domain/updates/updateEverything.logic.ts";

// Port of apps/web's UpdateEverythingDialog: one row per machine with what updates there, the
// skipped machines and why, and how many running threads the restarts interrupt.

const APP_LABELS = {
  "this-app": msg("This app"),
  server: msg("Server"),
  "desktop-app": msg("Desktop app"),
} as const;

export interface UpdateEverythingDialogOptions<M> {
  readonly key: string;
  readonly open: boolean;
  readonly m: Messages;
  readonly version: string | null;
  /** `version` is where servers move to; this app has no update in this run. */
  readonly serversOnly?: boolean | undefined;
  readonly providerCount: number;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
  /** Running threads on the machines that restart; null while counting. */
  readonly running: { readonly stopped: number; readonly continuing: number } | null;
  readonly onConfirm: M;
  readonly onClose: M;
  /** Overrides the "Update N machines?" title, for an update-track switch. */
  readonly title?: string | undefined;
  readonly confirmLabel?: string | undefined;
  readonly notes?: ReadonlyArray<string> | undefined;
  /** This app's release notes, when the run installs its update. */
  readonly releaseNotes?: View.Children<M, never> | null | undefined;
  /** Shown in place of running-thread counts; disables the confirm button. */
  readonly disabledReason?: string | null | undefined;
  /** The confirmed work is starting; it cannot be cancelled from here. */
  readonly busy?: boolean | undefined;
  /** Machines are still looking for provider updates, so more rows can appear. */
  readonly checking?: boolean | undefined;
  /** The last check for updates failed, so an empty list does not mean up to date. */
  readonly checkFailed?: boolean | undefined;
}

function runningText(
  running: { readonly stopped: number; readonly continuing: number },
  m: Messages,
) {
  const count = running.stopped + running.continuing;
  const interrupted = m(
    msg`${plural({ count }, { one: gtPart`${{ count }} running thread will be interrupted.`, other: gtPart`${{ count }} running threads will be interrupted.` })}`,
  );
  if (running.stopped === 0) {
    return m(
      msg`${plural({ count }, { one: gtPart`${{ count }} running thread will be interrupted and can resume after the restart.`, other: gtPart`${{ count }} running threads will be interrupted and can resume after the restart.` })}`,
    );
  }
  if (running.continuing === 0) return interrupted;
  return `${interrupted} ${m(
    msg`${plural({ count: running.continuing }, { one: gtPart`${{ count: running.continuing }} can resume after the restart.`, other: gtPart`${{ count: running.continuing }} can resume after the restart.` })}`,
  )}`;
}

export function UpdateEverythingDialog<M>(h: Html.H<M>, options: UpdateEverythingDialogOptions<M>) {
  const { m, rows } = options;
  const updating = rows.filter((row) => row.app !== null || row.providers.length > 0);
  const skipped = rows.filter((row) => row.skipped !== null);
  const notes = options.notes ?? [];
  const disabledReason = options.disabledReason ?? null;
  const busy = options.busy === true;
  const running = options.running;
  const hasNothingToUpdate = options.title === undefined && updating.length === 0;
  const releaseNotes = options.releaseNotes ?? null;
  const hasBody =
    notes.length > 0 || updating.length > 0 || skipped.length > 0 || releaseNotes !== null;
  const description = [
    options.version === null
      ? null
      : options.serversOnly === true
        ? // Servers move to this app's version, which is not always the newest release.
          m(msg`Servers to ${{ version: options.version }}`)
        : `T3 Code ${options.version}`,
    options.providerCount > 0
      ? m(
          msg`${plural({ count: options.providerCount }, { one: gtPart`${{ count: options.providerCount }} provider update`, other: gtPart`${{ count: options.providerCount }} provider updates` })}`,
        )
      : null,
    options.checking === true ? m(msg("Checking for more…")) : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
  return Dialog.AlertRoot(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: Dialog.events(h, { onClose: () => (busy ? undefined : options.onClose) }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        size: "xl",
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              options.title ??
                (updating.length === 0
                  ? options.checking === true
                    ? m(msg("Checking for updates…"))
                    : skipped.length > 0
                      ? m(msg("Nothing to update"))
                      : options.checkFailed === true
                        ? m(msg("Could not check for updates"))
                        : m(msg("Up to date"))
                  : m(
                      msg`${plural({ count: updating.length }, { one: gtPart`Update ${{ count: updating.length }} machine?`, other: gtPart`Update ${{ count: updating.length }} machines?` })}`,
                    )),
            ),
            hasNothingToUpdate || description === ""
              ? null
              : Dialog.Description(h, dialog).children(description),
          ),
          hasBody &&
            Dialog.Panel(h).children(
              notes.map((note) =>
                h.p.key(note).class("text-muted-foreground text-sm wrap-anywhere").children(note),
              ),
              updating.length > 0 &&
                h.div
                  .attr("role", "table")
                  .class(
                    "grid grid-cols-[minmax(4rem,max-content)_max-content_minmax(min-content,1fr)] gap-x-4 text-sm",
                  )
                  .children(
                    h.div
                      .attr("role", "row")
                      .class(
                        "col-span-full grid grid-cols-subgrid border-b pb-1.5 text-muted-foreground text-xs",
                      )
                      .children(
                        h.span.attr("role", "columnheader").children(m(msg("Machine"))),
                        h.span.attr("role", "columnheader").children("T3 Code"),
                        h.span.attr("role", "columnheader").children(m(msg("Providers"))),
                      ),
                    updating.map((row) =>
                      h.div
                        .key(row.environmentId ?? "this-app")
                        .attr("role", "row")
                        .attr("data-update-row", row.label)
                        .class(
                          "col-span-full grid grid-cols-subgrid border-b border-border/50 py-1.5 last:border-b-0",
                        )
                        .children(
                          h.span
                            .attr("role", "cell")
                            .class("max-w-32 min-w-0 truncate")
                            .attr("title", row.label)
                            .children(row.label),
                          h.span
                            .attr("role", "cell")
                            .children(
                              row.app !== null ? m(APP_LABELS[row.app]) : null,
                              row.app === "this-app"
                                ? h.span
                                    .class("block text-muted-foreground text-xs")
                                    .children(m(msg("restarts last")))
                                : null,
                            ),
                          h.span.attr("role", "cell").children(row.providers.join(", ")),
                        ),
                    ),
                  ),
              skipped.length === 0
                ? null
                : h.details.class("text-xs").children(
                    h.summary
                      .class("cursor-pointer text-muted-foreground hover:text-foreground")
                      .children(
                        m(
                          msg`${plural({ count: skipped.length }, { one: gtPart`${{ count: skipped.length }} skipped`, other: gtPart`${{ count: skipped.length }} skipped` })}`,
                        ),
                      ),
                    h.div
                      .class(
                        "grid grid-cols-[minmax(0,max-content)_1fr] gap-x-3 gap-y-0.5 pt-1.5 ps-4.5 text-muted-foreground",
                      )
                      .children(
                        skipped.flatMap((row) => [
                          h.span
                            .key(`${row.environmentId ?? "this-app"}:label`)
                            .class("max-w-32 min-w-0 truncate")
                            .children(row.label),
                          h.span
                            .key(`${row.environmentId ?? "this-app"}:reason`)
                            .attr("data-skip-reason", row.label)
                            .class("wrap-anywhere")
                            .children(ServerUpdateErrorText(h, row.skipped ?? "", m)),
                        ]),
                      ),
                  ),
              releaseNotes === null
                ? null
                : h.section
                    .attr("aria-label", m(msg("Update release notes")))
                    .class("border-t pt-3")
                    .children(releaseNotes),
            ),
          Dialog.Footer(h).children(
            disabledReason !== null
              ? h.p
                  .class("self-center text-sm max-sm:order-1 max-sm:text-center sm:flex-1")
                  .children(disabledReason)
              : running !== null && running.stopped + running.continuing > 0
                ? h.p
                    .class(
                      "self-center text-muted-foreground text-sm max-sm:order-1 max-sm:text-center sm:flex-1",
                    )
                    .children(runningText(running, m))
                : null,
            Button(h, { variant: "outline", disabled: busy, onPress: options.onClose }).children(
              m(msg("Cancel")),
            ),
            Button(h, {
              disabled: disabledReason !== null || busy || hasNothingToUpdate,
              onPress: options.onConfirm,
            }).children(
              options.confirmLabel ?? m(msg({ context: "verb, confirms the update" })`Update`),
            ),
          ),
        ],
      }),
  });
}
