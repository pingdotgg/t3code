import type { ModelCapabilities } from "@t3tools/contracts/model";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Plus, X } from "lucide";

import { Button, Input, LucideIcon, Switch } from "../../ui/index.ts";
import {
  addChoice,
  addDescriptor,
  applyPreset,
  copyDescriptorsFrom,
  descriptorPresets,
  removeChoice,
  removeDescriptor,
  updateChoice,
  updateDescriptor,
  type CustomModelDraft,
  type EditorChoice,
  type EditorDescriptor,
} from "./AgentsCustomModelDraft.ts";
import {
  ProvidersSettingsMessage as Msg,
  type ProvidersSettingsMessage,
} from "./AgentsProvidersState.ts";
import { SettingsSelect } from "./DataSelect.ts";

type H = Html.H<ProvidersSettingsMessage>;

const CUSTOM_ID_VALUE = "__custom__";

export interface CopyFromModel {
  readonly slug: string;
  readonly name: string;
  readonly capabilities?: ModelCapabilities | null | undefined;
}

/**
 * Enter in a text field saves and Escape cancels, as apps/web's editor handles keys. Only a fresh,
 * unmodified Escape cancels: one held on after closing an option menu keeps the draft.
 */
const editorKeys = (press: Html.KeyPayload) =>
  press.composing || press.repeat
    ? undefined
    : press.key === "Enter"
      ? Msg.PressedSaveCustomModelEdit()
      : press.key === "Escape" && !(press.alt || press.ctrl || press.meta || press.shift)
        ? Msg.PressedCancelCustomModelEdit()
        : undefined;

/** apps/web's CustomModelEditor: a saved custom model's display name and composer options. */
export const CustomModelEditor = (
  h: H,
  m: M,
  options: {
    readonly driver: string;
    readonly draft: CustomModelDraft;
    readonly error: string | null;
    readonly builtInModels: ReadonlyArray<CopyFromModel>;
  },
) => {
  const { driver, draft } = options;
  const presets = descriptorPresets(driver, m);
  const startFrom = options.builtInModels.filter(
    (model) => (model.capabilities?.optionDescriptors?.length ?? 0) > 0,
  );
  const changed = (next: CustomModelDraft, clearError = true) =>
    Msg.ChangedCustomModelEdit({ draft: next, clearError });
  const idSelectValue = (descriptor: EditorDescriptor) =>
    presets.some((preset) => preset.id === descriptor.id) ? descriptor.id : CUSTOM_ID_VALUE;

  const renderChoice = (descriptor: EditorDescriptor, choice: EditorChoice) =>
    h.div
      .key(choice.key)
      .class("flex items-center gap-2")
      .children(
        Input(h, {
          value: choice.id,
          size: "compact",
          width: "w-28",
          monospace: true,
          onUpdate: (value) =>
            changed(updateChoice(draft, descriptor.key, choice.key, { id: value })),
        })
          .attr(
            "placeholder",
            m(msg({ context: "placeholder for a choice's stored value" })`value`),
          )
          .attr("spellcheck", "false")
          .attr("aria-label", m(msg("Choice value")))
          .on("keydown", editorKeys, { preventDefault: false }),
        Input(h, {
          value: choice.label,
          size: "compact",
          width: "min-w-0 flex-1",
          onUpdate: (value) =>
            changed(updateChoice(draft, descriptor.key, choice.key, { label: value })),
        })
          .attr("placeholder", m(msg({ context: "noun, display name" })`Label`))
          .attr("aria-label", m(msg("Choice label")))
          .attr("dir", "auto")
          .on("keydown", editorKeys, { preventDefault: false }),
        h.label.class("flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground").children(
          Switch(h, {
            size: "sm",
            checked: choice.isDefault,
            label: m(msg("Default choice")),
            onCheckedChange: (checked) =>
              changed(updateChoice(draft, descriptor.key, choice.key, { isDefault: checked })),
          }),
          m(msg({ context: "marks the default choice" })`Default`),
        ),
        Button(h, {
          variant: "ghost-muted",
          size: "icon-micro",
          onPress: changed(removeChoice(draft, descriptor.key, choice.key)),
        })
          .attr("aria-label", m(msg("Remove choice")))
          .children(LucideIcon(h, X, { size: 12 })),
      );

  const renderDescriptor = (descriptor: EditorDescriptor, index: number) =>
    h.div
      .key(descriptor.key)
      .class("flex flex-col gap-2 rounded-md border border-border/60 bg-background/40 p-2.5")
      .children(
        h.div.class("flex flex-wrap items-center gap-2").children(
          h.span
            .class("w-14 shrink-0 text-2xs text-muted-foreground")
            .children(m(msg`Option ${{ number: index + 1 }}`)),
          presets.length > 0
            ? SettingsSelect(h, {
                key: `option-id-${descriptor.key}`,
                label: m(msg("Option id")),
                width: "w-40",
                value: idSelectValue(descriptor),
                options: [
                  ...presets.map((preset) => ({
                    value: preset.id,
                    label: preset.id,
                    detail: preset.label,
                  })),
                  { value: CUSTOM_ID_VALUE, label: m(msg("Custom…")) },
                ],
                onChange: (value) =>
                  changed(
                    applyPreset(
                      draft,
                      descriptor.key,
                      presets.find((preset) => preset.id === value) ?? null,
                    ),
                  ),
              })
            : null,
          idSelectValue(descriptor) === CUSTOM_ID_VALUE
            ? Input(h, {
                value: descriptor.id,
                size: "compact",
                width: "w-36",
                monospace: true,
                onUpdate: (value) =>
                  changed(updateDescriptor(draft, descriptor.key, { id: value })),
              })
                .attr("placeholder", "optionId")
                .attr("spellcheck", "false")
                .attr("aria-label", m(msg("Option id")))
                .on("keydown", editorKeys, { preventDefault: false })
            : null,
          Input(h, {
            value: descriptor.label,
            size: "compact",
            width: "min-w-0 flex-1",
            onUpdate: (value) => changed(updateDescriptor(draft, descriptor.key, { label: value })),
          })
            .attr("placeholder", m(msg({ context: "noun, display name" })`Label`))
            .attr("aria-label", m(msg("Option label")))
            .attr("dir", "auto")
            .on("keydown", editorKeys, { preventDefault: false }),
          SettingsSelect(h, {
            key: `option-type-${descriptor.key}`,
            label: m(msg("Option type")),
            width: "w-24",
            value: descriptor.type,
            options: [
              { value: "select" as const, label: m(msg("Choices")) },
              {
                value: "boolean" as const,
                label: m(msg({ context: "noun, on/off option type" })`Toggle`),
              },
            ],
            onChange: (type) => changed(updateDescriptor(draft, descriptor.key, { type })),
          }),
          Button(h, {
            variant: "ghost-muted",
            size: "icon-micro",
            onPress: changed(removeDescriptor(draft, descriptor.key)),
          })
            .attr("aria-label", m(msg`Remove option ${{ number: index + 1 }}`))
            .children(LucideIcon(h, X, { size: 12 })),
        ),
        descriptor.type === "select"
          ? h.div.class("flex flex-col gap-1.5 pl-16").children(
              descriptor.choices.map((choice) => renderChoice(descriptor, choice)),
              Button(h, {
                variant: "ghost-muted",
                size: "xs",
                onPress: changed(addChoice(draft, descriptor.key)),
              })
                .class("-ml-2 self-start")
                .children(LucideIcon(h, Plus, { size: 12 }), m(msg("Add choice"))),
            )
          : null,
      );

  return h.div
    .class("mx-2 mt-1 mb-2 flex flex-col gap-3 rounded-md border border-border bg-muted/20 p-3")
    .children(
      h.div.class("flex flex-col gap-1").children(
        h.label
          .attr("for", `custom-model-name-${draft.slug}`)
          .class("text-xs text-muted-foreground")
          .children(m(msg("Display name"))),
        Input(h, {
          value: draft.name,
          size: "sm",
          width: "sm:w-72",
          onUpdate: (value) => changed({ ...draft, name: value }, false),
        })
          .attr("id", `custom-model-name-${draft.slug}`)
          .attr("dir", "auto")
          .attr("placeholder", draft.slug)
          .attr("spellcheck", "false")
          .attr("autofocus", "")
          .on("keydown", editorKeys, { preventDefault: false }),
      ),
      h.div.class("flex flex-col gap-2").children(
        h.div.class("flex flex-wrap items-center justify-between gap-2").children(
          h.span
            .class("text-xs text-muted-foreground")
            .children(m(msg("Options shown in the composer"))),
          startFrom.length > 0
            ? SettingsSelect(h, {
                key: "copy-from",
                label: m(msg("Copy options from a built-in model")),
                width: "w-44",
                value: null,
                placeholder: m(msg("Copy from…")),
                placeholderAsValue: true,
                options: startFrom.map((model) => ({ value: model.slug, label: model.name })),
                onChange: (slug) =>
                  changed(
                    copyDescriptorsFrom(
                      draft,
                      startFrom.find((model) => model.slug === slug)?.capabilities,
                      driver,
                    ),
                  ),
              })
            : null,
        ),
        draft.descriptors.length === 0
          ? h.p
              .class("text-xs text-muted-foreground/70")
              .children(
                m(msg("No custom options. The composer uses the provider's default options.")),
              )
          : null,
        draft.descriptors.map(renderDescriptor),
        h.div.class("flex flex-wrap gap-1").children(
          presets
            .filter(
              (preset) => !draft.descriptors.some((descriptor) => descriptor.id === preset.id),
            )
            .map((preset) =>
              Button(h, {
                variant: "ghost-muted",
                size: "xs",
                onPress: changed(addDescriptor(draft, preset)),
              })
                .key(`preset-${preset.id}`)
                .class("-ml-2 first:ml-0")
                .children(LucideIcon(h, Plus, { size: 12 }), preset.label),
            ),
          Button(h, {
            variant: "ghost-muted",
            size: "xs",
            onPress: changed(addDescriptor(draft, null)),
          }).children(LucideIcon(h, Plus, { size: 12 }), m(msg("Custom option"))),
        ),
      ),
      options.error
        ? h.p.attr("role", "alert").class("text-xs text-destructive").children(options.error)
        : null,
      h.div.class("flex gap-2").children(
        Button(h, {
          variant: "outline",
          size: "sm",
          onPress: Msg.PressedSaveCustomModelEdit(),
        }).children(m(msg({ context: "verb" })`Save`)),
        Button(h, {
          variant: "ghost",
          size: "sm",
          onPress: Msg.PressedCancelCustomModelEdit(),
        }).children(m(msg("Cancel"))),
      ),
    );
};
