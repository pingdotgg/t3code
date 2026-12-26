import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";
import { SecretProviderId, SecretReference } from "@t3tools/contracts/secretReference";
import { SecretSourceCheckResult } from "@t3tools/contracts/settingsSecretValue";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { KeyRound, TriangleAlert, Type } from "lucide";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { SecretSource } from "../../domain/settings/AgentsModel.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { Icons } from "../Icons.ts";
import { OnePasswordIconImage } from "./AgentsSourceControlIcons.ts";
import { Button, Input, LucideIcon, Select, Spinner, Tooltip } from "../../ui/index.ts";

// Port of apps/web's SecretSourceInput.tsx and SecretInput.tsx: a secret typed in, or a reference
// read from one of the environment's secret providers when it has any.

const STORED_VALUE = "__stored__";

export const SecretSourceInputProps = Schema.Struct({
  /** The typed draft (never a saved value, which is not sent back), or the saved reference. */
  value: Schema.Union([Schema.String, SecretReference]),
  /** `AgentsEnvironment.secretSources`; empty hides the source picker. */
  sources: Schema.Array(SecretSource),
  /** The field's accessible name, as apps/web's `aria-label`. */
  label: Schema.String,
  /** `AgentsEnvironment.secretSourceCheck`: offers a check of the committed reference. */
  canCheck: Schema.optionalKey(Schema.Boolean),
  /** A typed value is saved, so the field says so instead of showing it. */
  configured: Schema.optionalKey(Schema.Boolean),
  placeholder: Schema.optionalKey(Schema.NullOr(Schema.String)),
  disabled: Schema.optionalKey(Schema.Boolean),
  id: Schema.optionalKey(Schema.String),
  /** apps/web's input size: `sm` (default) in rows, `default` where the caller passes none. */
  size: Schema.optionalKey(Schema.Literals(["sm", "default"])),
  autofocus: Schema.optionalKey(Schema.Boolean),
  /** False leaves the source picker to the caller's layout, as apps/web's `children` parts. */
  showSource: Schema.optionalKey(Schema.Boolean),
  /** The caller's picked source, from a `SecretSourcePicker`; absent, the field picks its own. */
  provider: Schema.optionalKey(Schema.NullOr(SecretProviderId)),
});
export type SecretSourceInputProps = typeof SecretSourceInputProps.Type;

export const SecretSourceInputEvents = UiSchema.TaggedEnum({
  /** The typed value as it is typed. */
  ChangedValue: { value: Schema.String },
  /** The typed value on blur or Enter; an empty commit over a saved value is not sent. */
  CommittedValue: { value: Schema.String },
  /** A reference was committed, or `null` when the field went back to a typed value. */
  ChangedSecret: { secret: Schema.NullOr(SecretReference) },
  /** Whether the picked source and committed field can be saved. */
  ChangedValidity: { valid: Schema.Boolean },
});

const SecretCheck = Schema.Union([
  Schema.TaggedStruct("Checking", {}),
  Schema.TaggedStruct("Resolved", {}),
  Schema.TaggedStruct("Failed", { detail: Schema.String }),
]);

export const SecretSourceInputMessage = UiSchema.TaggedEnum({
  RequestedOpenSource: {},
  RequestedCloseSource: {},
  PickedSource: { provider: Schema.NullOr(SecretProviderId) },
  TypedValue: { value: Schema.String },
  CommittedValue: { value: Schema.String },
  TypedReference: { value: Schema.String },
  CommittedReference: { value: Schema.String },
  PressedCheck: {},
  CompletedCheck: { key: Schema.String, result: SecretSourceCheckResult },
  FailedCheck: { key: Schema.String },
});
type Msg = typeof SecretSourceInputMessage.Type;
type H = Html.H<Msg>;

export class CheckSecretSource extends Command.Service<CheckSecretSource>()(
  "settings/SecretSourceInput/CheckSecretSource",
  {
    args: { source: SecretReference },
    success: SecretSourceCheckResult,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ source }) => api.checkSecretSource(source);
    }),
  );
}

const decodeReference = Schema.decodeUnknownOption(SecretReference);

const secretOf = (value: SecretSourceInputProps["value"]) =>
  typeof value === "string" ? null : value;

/** The picked source not yet carried by a committed reference: the caller's, else this field's. */
const pendingOf = (props: SecretSourceInputProps, own: SecretProviderId | null) => {
  if (props.provider === undefined) return own;
  const secret = secretOf(props.value);
  return props.provider === null || props.provider === secret?.provider ? null : props.provider;
};

/** The source the field reads from: the caller's pick when controlled. */
const providerOf = (props: SecretSourceInputProps, own: SecretProviderId | null) =>
  props.provider !== undefined ? props.provider : (own ?? secretOf(props.value)?.provider ?? null);

const checkKey = (secret: SecretReference) => `${secret.provider}\u0000${secret.reference}`;

/** The source's reference syntax, from the secret provider definitions this build knows. */
const definitionOf = (source: SecretSource | undefined, m: M) =>
  source === undefined ? undefined : configuredSecretSources({ [source.id]: source }, m)[0];

interface SourceSelectMessages<Msg> {
  readonly open: Msg;
  readonly close: Msg;
  readonly pick: (provider: SecretProviderId | null) => Msg;
}

const SourceSelect = <Msg>(
  h: Html.H<Msg>,
  props: {
    readonly sources: ReadonlyArray<SecretSource>;
    readonly label: string;
    readonly disabled?: boolean | undefined;
  },
  provider: SecretProviderId | null,
  open: boolean,
  m: M,
  messages: SourceSelectMessages<Msg>,
) => {
  const valueLabel = m(msg({ context: "secret source: a value typed in directly" })`Value`);
  const known = provider === null || props.sources.some((source) => source.id === provider);
  const items = [
    { value: STORED_VALUE, label: valueLabel, icon: LucideIcon(h, Type, { size: 14 }) },
    ...props.sources.map((source) => ({
      value: source.id,
      label: source.label,
      icon: OnePasswordIconImage(h),
    })),
    // A reference to a provider that is gone stays listed, so the field still says where it read.
    ...(known || provider === null
      ? []
      : [{ value: provider, label: provider, icon: LucideIcon(h, KeyRound, { size: 14 }) }]),
  ];
  const selected = provider ?? STORED_VALUE;
  const title =
    provider === null
      ? valueLabel
      : (props.sources.find((source) => source.id === provider)?.label ?? provider);
  return Select.Root(h, {
    key: "secret-source",
    props: {
      open,
      items: items.map((item) => ({ value: item.value, label: "" })),
      value: selected,
      disabled: props.disabled === true,
      align: "start",
      alignItemWithTrigger: false,
    },
    onEmit: Select.events(h, {
      onOpen: () => messages.open,
      onClose: () => messages.close,
      onPick: (value) =>
        messages.pick(value === STORED_VALUE ? null : SecretProviderId.make(value)),
    }),
    view: (select) =>
      h.div.class("contents").children(
        Select.Trigger(h, select, {
          size: "sm",
          width: "w-auto min-w-0 shrink-0",
          icon: items.find((item) => item.value === selected)?.icon ?? null,
        })
          .attr("aria-label", m(msg`${{ label: props.label }} source`))
          .attr("title", title),
        Select.Content(h, select, {
          children: items.map((item) =>
            Select.Item(h, select, item).key(item.value).attr("title", item.label),
          ),
        }),
      ),
  });
};

const CheckButton = (
  h: H,
  label: string,
  state: typeof SecretCheck.Type | null,
  disabled: boolean,
  m: M,
) => {
  const description =
    state === null
      ? m(msg("Check that the secret resolves"))
      : state._tag === "Checking"
        ? m(msg("Checking the secret"))
        : state._tag === "Resolved"
          ? m(msg("Secret resolved"))
          : state.detail;
  return Tooltip.Trigger(h, {
    key: "secret-check",
    label: description,
    render: (trigger) =>
      Button(h, {
        size: "icon-micro",
        variant: "ghost-muted",
        disabled: disabled || state?._tag === "Checking",
        onPress: SecretSourceInputMessage.PressedCheck(),
        element: trigger(h.button),
      })
        .attr(
          "aria-label",
          state?._tag === "Failed"
            ? m(msg`${{ label }} failed: ${{ detail: state.detail }}`)
            : state?._tag === "Resolved"
              ? m(msg`${{ label }} resolved`)
              : label,
        )
        .children(
          state?._tag === "Checking"
            ? Spinner(h, { resolve: m })
            : state?._tag === "Resolved"
              ? Icons.check(h, 12).class("text-success-foreground")
              : state?._tag === "Failed"
                ? LucideIcon(h, TriangleAlert, { size: 12 }).attr("class", "text-destructive")
                : Icons.refreshCw(h, 12),
        ),
  });
};

/**
 * A secret entered here, or read from a secret provider when the environment has one. Render it
 * with `SecretSourceInput(h, { props, onEmit })`; the caller saves on `CommittedValue` (typed) and
 * `ChangedSecret` (reference). It needs `SettingsAgentsApi` for the reference check.
 */
export const SecretSourceInput = Html.component({
  name: "SecretSourceInput",
  props: SecretSourceInputProps,
  events: SecretSourceInputEvents,
  model: Schema.Struct({
    sourceOpen: Schema.Boolean,
    /** A provider picked here; it applies once a reference for it is committed. */
    pendingProvider: Schema.NullOr(SecretProviderId),
    /** The reference being typed, or null to show the committed one. */
    draft: Schema.NullOr(Schema.String),
    /** A committed reference the provider's syntax refused, shown with its error. */
    rejected: Schema.NullOr(Schema.String),
    check: Schema.NullOr(Schema.Struct({ key: Schema.String, state: SecretCheck })),
  }),
  message: SecretSourceInputMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      sourceOpen: false,
      pendingProvider: null,
      draft: null,
      rejected: null,
      check: null,
    }),
    update: {
      RequestedOpenSource: ($) => $.evolve({ sourceOpen: true }),
      RequestedCloseSource: ($) => $.evolve({ sourceOpen: false }),
      PickedSource: ($, { provider }) => {
        const secret = secretOf($.props.value);
        const closed = $.evolve({ sourceOpen: false, rejected: null, draft: null });
        if (provider === null) {
          const back = closed
            .evolve({ pendingProvider: null })
            .emit(SecretSourceInputEvents.ChangedValidity({ valid: true }));
          return secret === null
            ? back
            : back.emit(SecretSourceInputEvents.ChangedSecret({ secret: null }));
        }
        return closed
          .evolve({ pendingProvider: provider === secret?.provider ? null : provider })
          .emit(SecretSourceInputEvents.ChangedValidity({ valid: provider === secret?.provider }));
      },
      TypedValue: ($, { value }) => $.emit(SecretSourceInputEvents.ChangedValue({ value })),
      CommittedValue: ($, { value }) =>
        $.props.configured === true && value === ""
          ? $.model
          : $.emit(SecretSourceInputEvents.CommittedValue({ value })),
      TypedReference: ($, { value }) => $.evolve({ draft: value }),
      CommittedReference: ($, { value }) => {
        const secret = secretOf($.props.value);
        const pending = pendingOf($.props, $.model.pendingProvider);
        const provider = providerOf($.props, $.model.pendingProvider);
        if (provider === null) return $.evolve({ draft: null });
        if (value.trim().length === 0) {
          const cleared = pending === null && secret !== null;
          const next = $.evolve({ draft: null, rejected: null }).emit(
            SecretSourceInputEvents.ChangedValidity({ valid: cleared }),
          );
          return cleared
            ? next.emit(SecretSourceInputEvents.ChangedSecret({ secret: null }))
            : next;
        }
        const m = messagesFor($.reads.i18n.locale);
        const source = definitionOf(
          $.props.sources.find((entry) => entry.id === provider),
          m,
        );
        const reference =
          source === undefined
            ? Option.getOrUndefined(decodeReference({ provider, reference: value.trim() }))
            : secretRequestReference(source, value);
        if (reference === undefined) {
          return $.evolve({ draft: null, rejected: value }).emit(
            SecretSourceInputEvents.ChangedValidity({ valid: false }),
          );
        }
        return $.evolve({ draft: null, rejected: null, pendingProvider: null })
          .emit(SecretSourceInputEvents.ChangedValidity({ valid: true }))
          .emit(SecretSourceInputEvents.ChangedSecret({ secret: reference }));
      },
      PressedCheck: ($) => {
        const secret = secretOf($.props.value);
        if (secret === null) return $.model;
        const key = checkKey(secret);
        return $.evolve({ check: { key, state: { _tag: "Checking" } } }).run(
          CheckSecretSource.make({ source: secret }).pipe(
            Command.match({
              onSuccess: (result) => SecretSourceInputMessage.CompletedCheck({ key, result }),
              onFailure: () => SecretSourceInputMessage.FailedCheck({ key }),
            }),
          ),
        );
      },
      CompletedCheck: ($, { key, result }) =>
        $.model.check?.key !== key ? $.model : $.evolve({ check: { key, state: result } }),
      FailedCheck: ($, { key }) => {
        if ($.model.check?.key !== key) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          check: { key, state: { _tag: "Failed", detail: m(msg("Could not reach the server")) } },
        });
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const secret = secretOf(props.value);
      const provider = providerOf(props, model.pendingProvider);
      const pending = pendingOf(props, model.pendingProvider);
      const committed = secret !== null && secret.provider === provider ? secret.reference : "";
      const definition = definitionOf(
        props.sources.find((source) => source.id === provider),
        m,
      );
      const disabled = props.disabled === true;
      const rejectedErrorId = `${props.id ?? `secret-${props.label.replace(/\W+/g, "-")}`}-reference-error`;
      const source: View.Content<Msg> | null =
        props.showSource === false || (props.sources.length === 0 && provider === null)
          ? null
          : SourceSelect(h, props, provider, model.sourceOpen, m, {
              open: SecretSourceInputMessage.RequestedOpenSource(),
              close: SecretSourceInputMessage.RequestedCloseSource(),
              pick: (picked) => SecretSourceInputMessage.PickedSource({ provider: picked }),
            });
      const valueField =
        provider === null
          ? Input(h, {
              value: typeof props.value === "string" ? props.value : "",
              size: props.size ?? "sm",
              disabled,
              onUpdate: (value) => SecretSourceInputMessage.TypedValue({ value }),
            })
              .attr("id", props.id)
              .attr("autofocus", props.autofocus === true ? "" : undefined)
              .attr("type", "password")
              .attr("autocomplete", "off")
              .attr("spellcheck", "false")
              .attr("aria-label", props.label)
              .attr(
                "placeholder",
                props.configured === true
                  ? m(msg("Stored secret, enter a new value to replace"))
                  : (props.placeholder ?? m(msg("Not set"))),
              )
              .on("change", ({ value }) => SecretSourceInputMessage.CommittedValue({ value }))
          : h.div.class("flex min-w-0 flex-1 flex-col gap-1").children(
              h.div.class("flex min-w-0 items-center gap-1.5").children(
                Input(h, {
                  value: model.draft ?? model.rejected ?? committed,
                  size: props.size ?? "sm",
                  width: "min-w-0 flex-1",
                  monospace: true,
                  disabled,
                  invalid: model.rejected !== null,
                  onUpdate: (value) => SecretSourceInputMessage.TypedReference({ value }),
                })
                  .attr("id", props.id)
                  .attr("autocomplete", "off")
                  .attr("spellcheck", "false")
                  .attr("placeholder", definition?.referencePlaceholder)
                  .attr("aria-label", m(msg`${{ label: props.label }} reference`))
                  .attr("aria-describedby", model.rejected === null ? undefined : rejectedErrorId)
                  // `change` fires on blur and on Enter, apps/web's DraftInput commits.
                  .on("change", ({ value }) =>
                    SecretSourceInputMessage.CommittedReference({ value }),
                  ),
                props.canCheck === true &&
                  secret !== null &&
                  pending === null &&
                  model.rejected === null
                  ? CheckButton(
                      h,
                      m(msg`Check ${{ label: props.label }}`),
                      model.check?.key === checkKey(secret) ? model.check.state : null,
                      disabled,
                      m,
                    )
                  : null,
              ),
              model.rejected === null
                ? null
                : h.p
                    .attr("id", rejectedErrorId)
                    .attr("role", "alert")
                    .class("text-2xs text-destructive")
                    .children(
                      definition?.invalidReferenceMessage ??
                        m(msg("Enter a valid secret reference.")),
                    ),
            );
      return source === null
        ? valueField
        : h.div.class("flex min-w-0 flex-1 items-start gap-1.5").children(source, valueField);
    },
  })
  .pipe(Component.provide(CheckSecretSource.layer));

export const SecretSourcePickerProps = Schema.Struct({
  sources: Schema.Array(SecretSource),
  /** The field's accessible name; the picker is "{label} source". */
  label: Schema.String,
  /** The picked source, null for a typed value. */
  provider: Schema.NullOr(SecretProviderId),
  disabled: Schema.optionalKey(Schema.Boolean),
});

export const SecretSourcePickerEvents = UiSchema.TaggedEnum({
  ChangedProvider: { provider: Schema.NullOr(SecretProviderId) },
});

const SecretSourcePickerMessage = UiSchema.TaggedEnum({
  RequestedOpenPicker: {},
  RequestedClosePicker: {},
  PickedPickerSource: { provider: Schema.NullOr(SecretProviderId) },
});

/**
 * The source picker on its own, for a layout that puts it apart from the value, as apps/web's
 * environment variable rows do. Pass its `provider` to the field's `provider` and
 * `showSource: false`; the caller saves `null` when it goes back to a typed value.
 */
export const SecretSourcePicker = Html.component({
  name: "SecretSourcePicker",
  props: SecretSourcePickerProps,
  events: SecretSourcePickerEvents,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: SecretSourcePickerMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenPicker: ($) => $.evolve({ open: true }),
    RequestedClosePicker: ($) => $.evolve({ open: false }),
    PickedPickerSource: ($, { provider }) =>
      $.evolve({ open: false }).emit(SecretSourcePickerEvents.ChangedProvider({ provider })),
  },
  view: (h, model) =>
    h.props.sources.length === 0 && h.props.provider === null
      ? h.span.class("hidden")
      : SourceSelect(h, h.props, h.props.provider, model.open, messagesFor(h.reads.i18n.locale), {
          open: SecretSourcePickerMessage.RequestedOpenPicker(),
          close: SecretSourcePickerMessage.RequestedClosePicker(),
          pick: (provider) => SecretSourcePickerMessage.PickedPickerSource({ provider }),
        }),
});
