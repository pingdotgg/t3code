import {
  pastedSecretNameProblem,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import { ChevronDown, Eye, EyeOff, KeyRound, TriangleAlert } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Input, LucideIcon, Popover } from "../../ui/index.ts";
import { PendingKey } from "./pendingKeys.ts";

export const PastedSecretChipEvents = UiSchema.TaggedEnum({
  Removed: {},
  PastedAsIs: {},
  Renamed: { name: Schema.String },
  Replaced: {},
});

const PastedSecretChipMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ToggledReveal: {},
  EditedName: { value: Schema.String },
  PressedRename: {},
  PressedRemove: {},
  PressedPlain: {},
  CancelledPlain: {},
  ConfirmedPlain: {},
  PressedReplace: {},
});

/**
 * apps/web's PastedSecretChips entry: a pending key's chip, whose popover renames, reveals,
 * replaces, removes or pastes it as is. The key stays `Redacted`, so no history holds it.
 */
export const PastedSecretChip = Html.component({
  name: "PastedSecretChip",
  props: Schema.Struct({
    item: PendingKey,
    /** Its name repeats a saved reference or an earlier pending key. */
    duplicate: Schema.Boolean,
    /** Names a rename cannot take: saved references and every pending key. */
    takenNames: Schema.Array(Schema.String),
    busy: Schema.Boolean,
  }),
  events: PastedSecretChipEvents,
  model: Schema.Struct({
    open: Schema.Boolean,
    revealed: Schema.Boolean,
    confirming: Schema.Boolean,
    /** The name being typed; null shows the key's own. */
    name: Schema.NullOr(Schema.String),
  }),
  message: PastedSecretChipMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ open: false, revealed: false, confirming: false, name: null }),
  update: {
    // Each opening starts over, as apps/web's popup content mounts afresh.
    RequestedOpen: ($) => $.evolve({ open: true, revealed: false, confirming: false, name: null }),
    RequestedClose: ($) => $.evolve({ open: false }),
    ToggledReveal: ($) => $.evolve({ revealed: (revealed) => !revealed }),
    EditedName: ($, { value }) => $.evolve({ name: value }),
    PressedRename: ($) => {
      const name = $.model.name?.trim() ?? null;
      return name !== null && canRename($.props, name)
        ? $.evolve({ name: null }).emit(PastedSecretChipEvents.Renamed({ name }))
        : $.model;
    },
    PressedRemove: ($) => $.evolve({ open: false }).emit(PastedSecretChipEvents.Removed()),
    PressedPlain: ($) => $.evolve({ confirming: true }),
    CancelledPlain: ($) => $.evolve({ confirming: false }),
    ConfirmedPlain: ($) =>
      $.props.busy
        ? $.model
        : $.evolve({ open: false, confirming: false }).emit(PastedSecretChipEvents.PastedAsIs()),
    PressedReplace: ($) => $.emit(PastedSecretChipEvents.Replaced()),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const { item, duplicate, busy } = h.props;
    const name = model.name ?? item.name;
    const value = Redacted.value(item.value);
    const renameReady = canRename(h.props, name.trim());
    const details = model.confirming
      ? h.div.class("space-y-2 text-xs").children(
          h.p.children(
            m(msg("The full key will appear in your draft and chat history if you send it.")),
          ),
          h.div.class("flex flex-wrap justify-end gap-1").children(
            Button(h, {
              type: "button",
              variant: "ghost",
              size: "xs",
              onPress: PastedSecretChipMessage.CancelledPlain(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              type: "button",
              variant: "destructive",
              size: "xs",
              disabled: busy,
              onPress: PastedSecretChipMessage.ConfirmedPlain(),
            }).children(m(msg("Paste as is"))),
          ),
        )
      : h.div.class("space-y-2 text-xs").children(
          h.div.class("flex items-center gap-1").children(
            Input(h, {
              value: name,
              size: "compact",
              monospace: true,
              disabled: busy,
              onUpdate: (next) => PastedSecretChipMessage.EditedName({ value: next }),
            })
              .attr("aria-label", m(msg("Key name")))
              .attr("autocomplete", "off")
              .attr("spellcheck", "false")
              .on(
                "keydown",
                ({ key }) =>
                  key === "Enter" ? PastedSecretChipMessage.PressedRename() : undefined,
                { preventDefault: true },
              ),
            name.trim() !== item.name &&
              Button(h, {
                type: "button",
                size: "xs",
                disabled: !renameReady || busy,
                onPress: PastedSecretChipMessage.PressedRename(),
              }).children(m(msg("Rename"))),
          ),
          h.div.class("flex items-center justify-between gap-2").children(
            h.code
              .class("break-all")
              .children(model.revealed ? value : `•••• •••• ${value.slice(-4)}`),
            Button(h, {
              type: "button",
              variant: "ghost",
              size: "icon-xs",
              onPress: PastedSecretChipMessage.ToggledReveal(),
            })
              .attr("aria-label", m(msg`Show ${{ label: item.name }}`))
              .attr("aria-pressed", model.revealed ? "true" : "false")
              .children(LucideIcon(h, model.revealed ? EyeOff : Eye).attr("aria-hidden", "true")),
          ),
          duplicate &&
            h.div
              .class("flex flex-wrap items-center justify-between gap-1 text-warning-foreground")
              .children(
                m(msg("Duplicate key name")),
                Button(h, {
                  type: "button",
                  size: "xs",
                  variant: "warning-outline",
                  disabled: busy,
                  onPress: PastedSecretChipMessage.PressedReplace(),
                }).children(m(msg("Replace existing"))),
              ),
          h.p
            .class("text-muted-foreground")
            .children(secretRequestPrivacyNote({ delivery: "file" }, m)),
          h.div.class("flex flex-wrap justify-between gap-1").children(
            Button(h, {
              type: "button",
              size: "xs",
              variant: "ghost-destructive",
              disabled: busy,
              onPress: PastedSecretChipMessage.PressedRemove(),
            }).children(m(msg("Remove"))),
            Button(h, {
              type: "button",
              size: "xs",
              variant: "outline",
              disabled: busy,
              onPress: PastedSecretChipMessage.PressedPlain(),
            }).children(m(msg("Paste as is"))),
          ),
        );
    return Popover.Root(h, {
      key: "popover",
      props: { open: model.open, side: "top", align: "start" },
      onEmit: Popover.events(h, {
        onOpen: () => PastedSecretChipMessage.RequestedOpen(),
        onClose: () => PastedSecretChipMessage.RequestedClose(),
      }),
      view: (popover) =>
        h.span.class("contents").children(
          Button(h, {
            element: popover.trigger({ element: h.button }),
            type: "button",
            size: "xs",
            variant: duplicate ? "warning-outline" : "outline",
            disabled: busy,
          })
            .attr("data-pasted-key", "true")
            .children(
              LucideIcon(h, duplicate ? TriangleAlert : KeyRound)
                .attr("aria-hidden", "true")
                .attr("class", "text-warning-foreground"),
              h.span
                .attr("dir", "auto")
                .class("max-w-[min(55vw,14rem)] truncate")
                .children(item.name),
              LucideIcon(h, ChevronDown).attr("aria-hidden", "true"),
            ),
          Popover.Content(h, popover, {
            popupClass: "w-80 max-w-[calc(100vw-2rem)]",
            padding: "none",
            popupAttributes: { "aria-label": item.name },
            children: [h.div.class("p-3").children(details)],
          }),
        ),
    });
  },
});

const canRename = (
  props: { readonly item: PendingKey; readonly takenNames: ReadonlyArray<string> },
  name: string,
) => name !== props.item.name && pastedSecretNameProblem(name, props.takenNames) === null;
