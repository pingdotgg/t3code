import * as UiSchema from "effect/ui/UiSchema";
import { HIGHLIGHTED_FORCED_COLORS } from "../../ui/internal.ts";
import * as Html from "effect/ui/html/Html";
import { elevenLabsIcon, openRouterIcon, xaiIcon } from "@t3tools/client-runtime/provider-clients";
import * as Schema from "effect/Schema";
import { hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";

import { Mic, MicOff, Monitor, Volume2, VolumeX } from "lucide";

import { inputClass, LucideIcon, Select } from "../../ui/index.ts";
import { RuntimeModeIcon } from "../composer/ComposerControls.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { isRuntimeModeValue } from "../../domain/composer/composerLogic.ts";
import { Icons } from "../Icons.ts";

// apps/web's settings selects: a Base UI Select whose popup aligns to the trigger's end and
// does not cover it (`align="end" alignItemWithTrigger={false}`). The open state lives here so
// each section only hears the picked value.

const Choice = Schema.Struct({
  value: Schema.String,
  /** What the trigger shows once this choice is picked. */
  label: Schema.String,
  /** The list's own wording when it differs, as "Comfortable (default)" beside "Comfortable". */
  menuLabel: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  /**
   * What the trigger shows once this is picked, when it isn't `label`: text, then muted text, as
   * apps/web's cloud destination "OpenAI" + " via {environment}".
   */
  trigger: Schema.optional(Schema.Struct({ text: Schema.String, muted: Schema.String })),
  /** Muted text at the item's end, as apps/web's viewport sizes. */
  detail: Schema.optional(Schema.String),
  /** The heading of the run of choices this one belongs to, as apps/web's `SelectGroupLabel`. */
  group: Schema.optional(Schema.String),
  /** Shown but not pickable, as apps/web's `SelectItem disabled`. */
  disabled: Schema.optional(Schema.Boolean),
  /**
   * Text with a sensitive part, as apps/web's blurred logins: `before`, then `secret` (blurred to
   * `placeholder` while `hidden`, read as `hiddenLabel`), then `after`. `label` stays plain text
   * for typeahead, so it shouldn't contain the secret while hidden.
   */
  redaction: Schema.optional(
    Schema.Struct({
      before: Schema.String,
      secret: Schema.String,
      placeholder: Schema.String,
      after: Schema.String,
      hidden: Schema.Boolean,
      hiddenLabel: Schema.String,
    }),
  ),
});
type Choice = typeof Choice.Type;
export type Redaction = NonNullable<Choice["redaction"]>;

/** A choice's text with its secret blurred, as apps/web's RedactedLogin inside a select. */
const redactedText = <M>(h: Html.H<M>, redaction: Redaction) =>
  h.span
    .class("flex min-w-0 items-center gap-1")
    .children(
      redaction.before === "" ? null : h.span.class("shrink-0").children(redaction.before),
      redaction.hidden
        ? h.span
            .class("min-w-0 truncate font-mono text-2xs")
            .children(
              h.span
                .attr("aria-hidden", "true")
                .class("select-none blur-xs")
                .children(redaction.placeholder),
              h.span.class("sr-only").children(redaction.hiddenLabel),
            )
        : h.span.class("min-w-0 truncate font-mono text-2xs").children(redaction.secret),
      redaction.after === "" ? null : h.span.class("shrink-0").children(redaction.after),
    );

export const DataSelectProps = Schema.Struct({
  label: Schema.String,
  value: Schema.NullOr(Schema.String),
  placeholder: Schema.optional(Schema.String),
  /** The placeholder reads as the value, for an action menu such as apps/web's "Copy from…". */
  placeholderAsValue: Schema.optional(Schema.Boolean),
  choices: Schema.Array(Choice),
  disabled: Schema.optional(Schema.Boolean),
  width: Schema.optional(Schema.String),
  /** Draws each choice's icon, as apps/web's permissions and transcription selects do. */
  iconSet: Schema.optional(
    Schema.Literals([
      "runtime-mode",
      "voice-destination",
      "read-aloud",
      "environment",
      "diff-color-scheme",
    ]),
  ),
});

export const DataSelectMessage = UiSchema.TaggedEnum({
  RequestedOpenSelect: {},
  RequestedCloseSelect: {},
  PickedSelectChoice: { value: Schema.String },
});

export const DataSelectEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String } });

/** apps/web's "Transcribe with" icons: off, an environment, or a destination set elsewhere. */
const choiceIcon = <M>(
  h: Html.H<M>,
  iconSet: "voice-destination" | "read-aloud" | "environment",
  value: string,
) =>
  iconSet === "environment"
    ? voiceDestinationIcon(h, "environment:")
    : iconSet === "read-aloud"
      ? readAloudIcon(h, value)
      : voiceDestinationIcon(h, value);

/**
 * apps/web's SpeechProviderIcon for read aloud: off, system voices, an environment's local model,
 * or a hosted provider's mark. A value is `off`, `system`, or `<provider>:<environment>`.
 */
const readAloudIcon = <M>(h: Html.H<M>, value: string) => {
  const provider = value.split(":", 1)[0] ?? value;
  const icon = READ_ALOUD_ICONS[provider];
  if (icon !== undefined) return packageIcon(h, icon);
  return h.span.class("inline-flex shrink-0").children(
    LucideIcon(h, provider === "off" ? VolumeX : provider === "system" ? Volume2 : Monitor, {
      size: 16,
    }),
  );
};

const READ_ALOUD_ICONS: Record<string, typeof openRouterIcon> = {
  openrouter: openRouterIcon,
  xai: xaiIcon,
  elevenlabs: elevenLabsIcon,
};

const CLOUD_DRIVERS: Record<string, { driver: string; name: string }> = {
  "cloud:openai": { driver: "codex", name: "OpenAI" },
};

// apps/web's CloudSpeechLogo: OpenAI draws its provider mark; OpenRouter and Grok Voice
// Transcribe draw their own package marks (ProviderPackageIcon).
const PACKAGE_ICONS: Record<string, typeof openRouterIcon> = {
  "cloud:openrouter": openRouterIcon,
  "cloud:xai": xaiIcon,
};

const voiceDestinationIcon = <M>(h: Html.H<M>, value: string) => {
  // A cloud value is `cloud:<provider>:<environment>`; its icon is the provider's.
  const provider = value.startsWith("cloud:") ? value.split(":", 2).join(":") : value;
  const cloud = CLOUD_DRIVERS[provider];
  if (cloud !== undefined) return ProviderIcon(h, { ...cloud, displayName: cloud.name, size: 16 });
  const icon = PACKAGE_ICONS[provider];
  if (icon !== undefined) return packageIcon(h, icon);
  return h.span.class("inline-flex shrink-0").children(
    LucideIcon(h, value === "off" ? MicOff : value.startsWith("environment:") ? Monitor : Mic, {
      size: 16,
    }),
  );
};

/** A provider's package mark, as apps/web's ProviderPackageIcon. */
export const packageIcon = <M>(h: Html.H<M>, icon: typeof openRouterIcon) =>
  h
    .el("svg")
    .attrs({ viewBox: icon.viewBox, width: "16", height: "16", "aria-hidden": "true" })
    .attr("class", "size-4 shrink-0 fill-(--icon-light) dark:fill-(--icon-dark)")
    .attr("style", `--icon-light:${icon.fill.light};--icon-dark:${icon.fill.dark}`)
    .children(
      icon.paths.map((path, index) => h.el("path").key(String(index)).attrs({ d: path.d })),
    );

/** apps/web's diff colors trigger: deletion and addition dots, in the scheme's order. */
const diffColorDots = <M>(h: Html.H<M>, scheme: string) =>
  h.span
    .attr("aria-hidden", "true")
    .class(
      scheme === "blue-orange" ? "flex shrink-0 flex-row-reverse gap-1" : "flex shrink-0 gap-1",
    )
    .children(
      h.span.class("size-2 rounded-full bg-diff-deletion"),
      h.span.class("size-2 rounded-full bg-diff-addition"),
    );

/** The icon a trigger leads with for the picked value, per `iconSet`. */
const triggerIcon = <M>(
  h: Html.H<M>,
  iconSet: "voice-destination" | "read-aloud" | "environment" | "diff-color-scheme",
  value: string,
) => (iconSet === "diff-color-scheme" ? diffColorDots(h, value) : choiceIcon(h, iconSet, value));

/** Consecutive choices that share a `group`, in order; ungrouped choices form their own runs. */
function choiceRuns(choices: ReadonlyArray<Choice>) {
  const runs: Array<{ group: string | undefined; choices: Array<Choice> }> = [];
  for (const choice of choices) {
    const last = runs.at(-1);
    if (last !== undefined && last.group === choice.group) last.choices.push(choice);
    else runs.push({ group: choice.group, choices: [choice] });
  }
  return runs;
}

export const DataSelectComponent = Html.component({
  name: "DataSelect",
  props: DataSelectProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: DataSelectMessage,
  events: DataSelectEvents,
  restore: (model) => ({ ...model, open: false }),
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenSelect: ($) => $.evolve({ open: true }),
    RequestedCloseSelect: ($) => $.evolve({ open: false }),
    PickedSelectChoice: ($, { value }) =>
      $.props.choices.some((choice) => choice.value === value && choice.disabled === true)
        ? $.model
        : $.evolve({ open: false }).emit(DataSelectEvents.Picked({ value })),
  },
  view: (h, model) => {
    const picked = h.props.choices.find((choice) => choice.value === h.props.value);
    const pickedRedaction = picked?.redaction;
    return Select.Root(h, {
      props: {
        open: model.open,
        items: h.props.choices,
        value: h.props.value,
        disabled: h.props.disabled,
        placeholder: h.props.placeholder,
        align: "end",
        alignItemWithTrigger: false,
      },
      onEmit: Select.events(h, {
        onOpen: () => DataSelectMessage.RequestedOpenSelect(),
        onClose: () => DataSelectMessage.RequestedCloseSelect(),
        onPick: (value) => DataSelectMessage.PickedSelectChoice({ value }),
      }),
      view: (select) =>
        h.div.class("contents").children(
          pickedRedaction !== undefined
            ? select
                .trigger(
                  h.button
                    .attr("data-slot", "select-trigger")
                    .class(
                      inputClass({ size: "sm" }),
                      h.props.width ?? "w-full sm:w-auto sm:min-w-40",
                      "inline-flex cursor-pointer items-center justify-between gap-2 text-left data-disabled:pointer-events-none data-disabled:opacity-64 data-popup-open:border-ring",
                    ),
                )
                .attr("aria-label", h.props.label)
                .children(
                  h.span.class("min-w-0 flex-1").children(redactedText(h, pickedRedaction)),
                  select
                    .icon(h.span.class("inline-flex shrink-0 opacity-70"))
                    .children(Icons.chevronDown(h, 12)),
                )
            : h.props.iconSet !== "runtime-mode"
              ? Select.Trigger(h, select, {
                  size: "sm",
                  dir:
                    picked !== undefined && hasRightToLeftLetter(picked.label)
                      ? textDirection(picked.label)
                      : undefined,
                  width: h.props.width ?? "w-full sm:w-auto sm:min-w-40",
                  icon:
                    h.props.iconSet === undefined
                      ? null
                      : h.props.value !== null
                        ? triggerIcon(h, h.props.iconSet, h.props.value)
                        : // apps/web: an unset "Transcribe with" shows the mic-off icon too.
                          h.props.iconSet === "voice-destination"
                          ? triggerIcon(h, h.props.iconSet, "off")
                          : null,
                  value:
                    picked?.trigger === undefined
                      ? undefined
                      : h.span.children(
                          picked.trigger.text,
                          h.span.class("text-muted-foreground").children(picked.trigger.muted),
                        ),
                })
                  .attr("aria-label", h.props.label)
                  .class(h.props.placeholderAsValue ? "[&_[data-placeholder]]:text-foreground" : "")
              : select
                  .trigger(
                    h.button.class(
                      inputClass({ size: "sm" }),
                      h.props.width ?? "w-full sm:w-auto sm:min-w-40",
                      "inline-flex cursor-pointer items-center justify-between gap-2 text-left data-disabled:pointer-events-none data-popup-open:border-ring",
                    ),
                  )
                  .attr("aria-label", h.props.label)
                  .children(
                    h.props.value !== null && isRuntimeModeValue(h.props.value)
                      ? h.span
                          .class("inline-flex shrink-0 text-muted-foreground")
                          .children(RuntimeModeIcon(h, h.props.value, 14))
                      : null,
                    select.value(h.span.class("min-w-0 flex-1 truncate")),
                    select
                      .icon(h.span.class("inline-flex shrink-0 opacity-70"))
                      .children(Icons.chevronDown(h, 12)),
                  ),
          Select.Content(h, select, {
            children: choiceRuns(h.props.choices).map((run, runIndex) => {
              const items = run.choices.map((choice) =>
                choice.redaction !== undefined
                  ? select
                      .item({
                        element: h.div
                          .attr("data-slot", "select-item")
                          .class(
                            "flex min-h-8 cursor-pointer select-none items-center rounded-sm px-2 py-1 text-base outline-none data-selected:bg-foreground/[0.08] data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm",
                            HIGHLIGHTED_FORCED_COLORS,
                          ),
                        value: choice.value,
                      })
                      .key(choice.value)
                      .children(
                        select
                          .itemText(h.div.class("min-w-0 flex-1"))
                          .children(redactedText(h, choice.redaction)),
                      )
                  : h.props.iconSet === "voice-destination" ||
                      h.props.iconSet === "read-aloud" ||
                      h.props.iconSet === "environment"
                    ? select
                        .item({
                          element: h.div.class(
                            "flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-sm py-1 ps-2 pe-4 text-base text-foreground outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground data-selected:bg-foreground/[0.08] sm:min-h-7 sm:text-sm",
                            HIGHLIGHTED_FORCED_COLORS,
                          ),
                          value: choice.value,
                        })
                        .key(choice.value)
                        // apps/web names a cloud item "OpenAI via {environment}" beside its short text.
                        .attr(
                          "aria-label",
                          (h.props.iconSet === "voice-destination" ||
                            h.props.iconSet === "read-aloud") &&
                            choice.menuLabel !== undefined
                            ? choice.label
                            : undefined,
                        )
                        .children(
                          choiceIcon(h, h.props.iconSet, choice.value),
                          select
                            .itemText(h.div.class("min-w-0 truncate"))
                            .children(choice.menuLabel ?? choice.label),
                        )
                    : choice.detail !== undefined
                      ? Select.Item(h, select, {
                          value: choice.value,
                          label: choice.menuLabel ?? choice.label,
                          trailing: h.span
                            .class("ms-5 text-xs tabular-nums text-muted-foreground")
                            .children(choice.detail),
                        }).key(choice.value)
                      : choice.description === undefined
                        ? Select.Item(h, select, {
                            value: choice.value,
                            label: choice.menuLabel ?? choice.label,
                          }).key(choice.value)
                        : select
                            .item({
                              element: h.div.class(
                                "flex min-h-8 min-w-64 cursor-pointer select-none items-center rounded-sm px-2 py-1 text-sm text-foreground outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground data-selected:bg-foreground/[0.08]",
                                HIGHLIGHTED_FORCED_COLORS,
                              ),
                              value: choice.value,
                            })
                            .key(choice.value)
                            .children(
                              h.div
                                .class("grid gap-0.5")
                                .children(
                                  h.span
                                    .class("inline-flex items-center gap-1.5 font-medium")
                                    .children(
                                      h.props.iconSet === "runtime-mode" &&
                                        isRuntimeModeValue(choice.value)
                                        ? h.span
                                            .class("inline-flex shrink-0 text-muted-foreground")
                                            .children(RuntimeModeIcon(h, choice.value, 14))
                                        : null,
                                      select
                                        .itemText(h.div.class("min-w-0 truncate"))
                                        .children(choice.menuLabel ?? choice.label),
                                    ),
                                  h.span
                                    .class("text-xs leading-4 text-muted-foreground")
                                    .children(choice.description),
                                ),
                            ),
              );
              return run.group === undefined
                ? h.div.key(`run-${runIndex}`).class("contents").children(items)
                : select
                    .group({ element: h.div.attr("data-slot", "select-group"), group: run.group })
                    .key(`group-${run.group}`)
                    .children(
                      select
                        .groupLabel({
                          element: h.div
                            .attr("data-slot", "select-group-label")
                            .class("px-2 py-1.5 text-xs font-medium text-muted-foreground"),
                          group: run.group,
                        })
                        .children(run.group),
                      items,
                    );
            }),
          }),
        ),
    });
  },
});

/**
 * A settings select whose value is one of `options`. Give it a `key` when a view has more than
 * one; `onChange` hears only values from `options`.
 */
export const SettingsSelect = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly value: V | null;
    readonly options: ReadonlyArray<{
      readonly value: V;
      readonly label: string;
      readonly menuLabel?: string | undefined;
      readonly description?: string | undefined;
      readonly detail?: string | undefined;
      readonly disabled?: boolean | undefined;
      /** A sensitive part drawn blurred, as apps/web's RedactedLogin. */
      readonly redaction?: Redaction | undefined;
    }>;
    readonly onChange: (value: V) => M | undefined;
    readonly placeholder?: string | undefined;
    /** The placeholder reads as the value: an action menu with no selection of its own. */
    readonly placeholderAsValue?: boolean | undefined;
    readonly disabled?: boolean | undefined;
    readonly width?: string | undefined;
    /** `diff-color-scheme` leads the trigger with the picked scheme's two color dots. */
    readonly iconSet?: "runtime-mode" | "environment" | "diff-color-scheme" | undefined;
  },
) =>
  DataSelectComponent(h, {
    key: options.key,
    props: {
      label: options.label,
      value: options.value,
      choices: options.options.map((option) => ({
        value: option.value,
        label: option.label,
        ...(option.menuLabel === undefined ? {} : { menuLabel: option.menuLabel }),
        ...(option.description === undefined ? {} : { description: option.description }),
        ...(option.detail === undefined ? {} : { detail: option.detail }),
        ...(option.disabled === undefined ? {} : { disabled: option.disabled }),
        ...(option.redaction === undefined ? {} : { redaction: option.redaction }),
      })),
      ...(options.iconSet === undefined ? {} : { iconSet: options.iconSet }),
      ...(options.placeholder === undefined ? {} : { placeholder: options.placeholder }),
      ...(options.placeholderAsValue === undefined
        ? {}
        : { placeholderAsValue: options.placeholderAsValue }),
      ...(options.disabled === undefined ? {} : { disabled: options.disabled }),
      ...(options.width === undefined ? {} : { width: options.width }),
    },
    onEmit: {
      Picked: ({ value }) => {
        const picked = options.options.find((option) => option.value === value);
        return picked === undefined || picked.disabled === true
          ? undefined
          : options.onChange(picked.value);
      },
    },
  });
