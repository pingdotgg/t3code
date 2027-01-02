import { vendorInstallerNote } from "@t3tools/client-runtime/provider-install";
import {
  isDiscoveringSignInMethods,
  plaintextStorageQuestion,
  providerAccountStatus,
  providerUsesCredentials,
} from "@t3tools/client-runtime/provider-sign-in";
import { signInKeyText } from "@t3tools/client-runtime/provider-instance-settings";
import { textDirection } from "@t3tools/shared/textDirection";
import { bidiTitle } from "../../lib/bidi.ts";
import { localeOf } from "../../i18n/messages.ts";
import * as Mount from "effect/ui/Mount";
import * as Redacted from "effect/Redacted";
import type * as Html from "effect/ui/html/Html";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  isProviderDriverKind,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { type SecretReference } from "@t3tools/contracts/secretReference";

import { Icons } from "../Icons.ts";
import type { AgentsEnvironment, AgentsLiveProvider } from "../../domain/settings/AgentsModel.ts";
import { MountProviderAuthTerminal } from "./AgentsProviderAuthTerminal.ts";
import {
  commandArguments,
  configValue,
  displayModels,
  filterModelEntries,
  genericVariables,
  runtimeFields,
  showsCommandArguments,
  valueRowKeys,
  type AgentsManagedLocks,
  type AgentsProviderRow,
  type AgentsRuntimeField,
} from "./AgentsProviderLogic.ts";
import type { AgentsProviderSettings } from "../../domain/settings/AgentsProvidersModel.ts";
import {
  ProvidersSettingsMessage as Msg,
  type ProvidersSettingsMessage,
  type ProvidersSettingsModel,
} from "./AgentsProvidersState.ts";
import { ArrowDown, ArrowUp, ChevronDown, Pencil, Plus, Star, X } from "lucide";

import { CustomModelEditor, type CopyFromModel } from "./AgentsCustomModelEditor.ts";
import { SecretSourceInput } from "./SecretSourceInput.ts";

import { SettingsSelect } from "./DataSelect.ts";
import {
  Button,
  Checkbox,
  CopyButton,
  Input,
  LinkButton,
  LucideIcon,
  Menu,
  Settings,
  Spinner,
  Switch,
  Textarea,
  Tooltip,
} from "../../ui/index.ts";

type H = Html.H<ProvidersSettingsMessage>;

/** A text field that commits when it loses focus or Enter is pressed. */
export const CommitInput = (
  h: H,
  m: M,
  options: {
    readonly label: string;
    readonly value: string;
    readonly onCommit: (value: string) => ProvidersSettingsMessage;
    readonly placeholder?: string | null | undefined;
    readonly type?: "text" | "password" | "url" | undefined;
    readonly disabled?: boolean | undefined;
    readonly mono?: boolean | undefined;
    readonly width?: string | undefined;
  },
) =>
  Input(h, {
    value: options.value,
    size: "sm",
    width: options.width ?? "w-full sm:w-56",
    monospace: options.mono,
    disabled: options.disabled,
  })
    .attr("type", options.type ?? "text")
    .attr("aria-label", options.label)
    .attr("spellcheck", "false")
    .attr("autocomplete", "off")
    .attr("placeholder", options.placeholder ?? "")
    .on("change", ({ value }) => options.onCommit(value));

const ClearButton = (
  h: H,
  m: M,
  label: string,
  onPress: ProvidersSettingsMessage,
  disabled = false,
) =>
  Button(h, { variant: "ghost-destructive", size: "icon-sm", disabled, onPress })
    .attr("aria-label", m(msg`Clear ${{ field: label }}`))
    .children(Icons.x(h, 12));

/**
 * apps/web's SecretSourceInput: a typed value or a secret-provider reference. Typed values are
 * never sent back, so a saved one shows as configured.
 */
export const SecretSourceControl = (
  h: H,
  m: M,
  options: {
    readonly slot: string;
    readonly label: string;
    readonly value: unknown;
    readonly configured: boolean;
    readonly placeholder?: string | null | undefined;
    readonly environment: AgentsEnvironment;
    /** False for plain secret fields, which apps/web draws with SecretInput. */
    readonly references: boolean;
    readonly onValue: (value: string) => ProvidersSettingsMessage;
    readonly onSecret: (secret: SecretReference | null) => ProvidersSettingsMessage;
    readonly onClear: ProvidersSettingsMessage | null;
    readonly disabled?: boolean | undefined;
    readonly mono?: boolean | undefined;
  },
) => {
  const reference: SecretReference | null = isSecretReference(options.value) ? options.value : null;
  return h.div
    .class("flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56")
    .children(
      h.div.class(options.mono ? "min-w-0 flex-1 font-mono" : "min-w-0 flex-1").children(
        SecretSourceInput(h, {
          key: `secret:${options.slot}`,
          props: {
            value: reference ?? "",
            sources: options.references ? options.environment.secretSources : [],
            label: options.label,
            canCheck: options.environment.secretSourceCheck,
            configured: options.configured && reference === null,
            placeholder: options.placeholder ?? null,
            ...(options.disabled === undefined ? {} : { disabled: options.disabled }),
          },
          onEmit: (event) =>
            event._tag === "CommittedValue"
              ? options.onValue(event.value)
              : event._tag === "ChangedSecret"
                ? options.onSecret(event.secret)
                : undefined,
        }),
      ),
      options.onClear !== null && (reference !== null || options.configured)
        ? ClearButton(h, m, options.label, options.onClear, options.disabled)
        : null,
    );
};

const secretSlot = (instanceId: ProviderInstanceId, target: string, key: string) =>
  `${instanceId}:${target}:${key}`;

const RuntimeFieldControl = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  field: AgentsRuntimeField,
  locked: boolean,
) => {
  const value = configValue(row.instance.config, field.key);
  const instanceId = row.instanceId;
  const key = field.key;
  if (field.control === "switch") {
    return Switch(h, {
      checked: typeof value === "boolean" ? value : field.defaultBooleanValue,
      label: field.label,
      disabled: locked,
      onToggle: Msg.ToggledRuntimeField({
        instanceId,
        key,
        value: !(typeof value === "boolean" ? value : field.defaultBooleanValue),
      }),
    });
  }
  if (field.control === "select") {
    return SettingsSelect(h, {
      key: `runtime:${instanceId}:${key}`,
      label: field.label,
      disabled: locked,
      value: typeof value === "string" ? value : (field.options[0]?.value ?? ""),
      options: field.options,
      onChange: (next) =>
        Msg.ChangedRuntimeField({
          instanceId,
          key,
          value: next === field.options[0]?.value ? "" : next,
        }),
      width: "w-full sm:w-56",
    });
  }
  if (field.control === "textarea") {
    return Textarea(h, { size: "sm" })
      .attr("aria-label", field.label)
      .attr("placeholder", field.placeholder ?? "")
      .attr("spellcheck", "false")
      .disabled(locked)
      .class("w-full sm:w-80")
      .value(typeof value === "string" ? value : "")
      .on("change", ({ value: next }) => Msg.ChangedRuntimeField({ instanceId, key, value: next }));
  }
  return CommitInput(h, m, {
    label: field.label,
    value: typeof value === "string" ? value : "",
    placeholder: field.placeholder,
    type: field.control === "password" ? "password" : "text",
    disabled: locked,
    onCommit: (next) => Msg.ChangedRuntimeField({ instanceId, key, value: next }),
  });
};

export const RuntimeFields = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  environment: AgentsEnvironment,
  model: ProvidersSettingsModel,
  locks: AgentsManagedLocks | null,
) => [
  ...runtimeFields(row.definition, row.instance.config, m).map((field) => {
    const locked = locks?.configKeys.has(field.key) === true;
    const instanceId = row.instanceId;
    const key = field.key;
    const value = configValue(row.instance.config, key);
    return h.div.key(field.key).children(
      field.secret || field.acceptsSecretReference
        ? Settings.Row(h, {
            title: field.label,
            description: field.description,
            status: locked ? locks!.reason : undefined,
            controls: [
              SecretSourceControl(h, m, {
                slot: secretSlot(instanceId, "config", key),
                label: field.label,
                value,
                configured: typeof value === "string" && value.length > 0,
                placeholder: field.placeholder,
                environment,
                references: field.acceptsSecretReference === true,
                disabled: locked,
                onValue: (next) => Msg.ChangedRuntimeField({ instanceId, key, value: next }),
                onSecret: (secret) =>
                  Msg.ChangedSecret({ instanceId, target: "config", key, secret }),
                onClear: Msg.PressedClearRuntimeField({ instanceId, key }),
              }),
            ],
          })
        : Settings.Row(h, {
            title: field.label,
            description: field.description ?? undefined,
            status: locked ? locks!.reason : undefined,
            control: RuntimeFieldControl(h, m, row, field, locked),
          }),
    );
  }),
  showsCommandArguments(row.definition, row.instance.config)
    ? h.div.key("command-args").children(CommandArguments(h, m, row, locks))
    : null,
];

const CommandArguments = (h: H, m: M, row: AgentsProviderRow, locks: AgentsManagedLocks | null) => {
  const args = commandArguments(row.instance.config);
  const keys = valueRowKeys(args);
  const locked = locks?.configKeys.has("commandArgs") === true;
  return Settings.Row(h, {
    title: m(msg("Arguments")),
    description: m(msg("One literal argument per row, in launch order.")),
    status: locked ? locks!.reason : undefined,
    control: Button(h, {
      variant: "outline",
      size: "sm",
      disabled: locked,
      onPress: Msg.PressedAddCommandArgument({ instanceId: row.instanceId }),
    }).children(Icons.plus(h, 12), m(msg("Add argument"))),
    children:
      args.length === 0
        ? []
        : [
            h.div.class("mt-3 min-w-0 space-y-2 pb-2").children(
              args.map((argument, index) =>
                h.div
                  .key(keys[index] ?? String(index))
                  .class("flex min-w-0 items-center gap-1.5")
                  .children(
                    CommitInput(h, m, {
                      label: m(msg`Argument ${{ number: index + 1 }}`),
                      value: argument,
                      mono: true,
                      disabled: locked,
                      onCommit: (value) =>
                        Msg.ChangedCommandArgument({ instanceId: row.instanceId, index, value }),
                      width: "w-full",
                    }),
                    Button(h, {
                      variant: "ghost-destructive",
                      size: "icon-sm",
                      disabled: locked,
                      onPress: Msg.PressedRemoveCommandArgument({
                        instanceId: row.instanceId,
                        index,
                      }),
                    })
                      .attr("aria-label", m(msg`Remove argument ${{ number: index + 1 }}`))
                      .children(Icons.x(h, 12)),
                  ),
              ),
            ),
          ],
  });
};

/** The key the driver can use in place of a sign-in, such as an API key. Always a secret. */
export const EnvironmentFields = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  environment: AgentsEnvironment,
  model: ProvidersSettingsModel,
  locks: AgentsManagedLocks | null,
) => {
  const key = row.definition?.signInKey;
  if (key === undefined) return [];
  const field = signInKeyText(key, m);
  const variable = row.instance.environment?.find((entry) => entry.name === field.name);
  const locked =
    locks?.wholeEnvironment === true || locks?.environmentNames.has(field.name) === true;
  const instanceId = row.instanceId;
  return [
    h.div.key(field.name).children(
      Settings.Row(h, {
        title: field.label,
        description: field.description,
        status: locked ? locks!.reason : undefined,
        controls: [
          SecretSourceControl(h, m, {
            slot: secretSlot(instanceId, "environment", field.name),
            label: field.label,
            value: variable?.value,
            configured:
              variable?.valueRedacted === true ||
              (typeof variable?.value === "string" && variable.value.length > 0),
            placeholder: field.placeholder,
            environment,
            references: true,
            disabled: locked,
            onValue: (value) =>
              Msg.ChangedEnvironmentField({ instanceId, name: field.name, value }),
            onSecret: (secret) =>
              Msg.ChangedSecret({ instanceId, target: "environment", key: field.name, secret }),
            onClear: variable
              ? Msg.PressedClearEnvironmentField({ instanceId, name: field.name })
              : null,
          }),
        ],
      }),
    ),
  ];
};

export const VariablesEditor = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  environment: AgentsEnvironment,
  model: ProvidersSettingsModel,
  locks: AgentsManagedLocks | null,
) => {
  const variables = genericVariables(row);
  const keys = valueRowKeys(variables.map((variable) => variable.name));
  const instanceId = row.instanceId;
  const whole = locks?.wholeEnvironment === true;
  const draft = model.variableDraft?.instanceId === instanceId ? model.variableDraft : null;
  return Settings.Row(h, {
    title: m(msg("Variables")),
    description: m(msg("API keys, base URLs, and other per-instance CLI settings.")),
    status: whole ? locks!.reason : undefined,
    control: Button(h, {
      variant: "outline",
      size: "sm",
      disabled: whole || draft !== null,
      onPress: Msg.PressedAddVariable({ instanceId }),
    }).children(Icons.plus(h, 12), m(msg("Add variable"))),
    children: [
      variables.length === 0 && draft === null
        ? null
        : h.div.class("mt-3 min-w-0 space-y-2 pb-2").children(
            variables.map((variable, index) => {
              const locked = whole || locks?.environmentNames.has(variable.name) === true;
              return h.div
                .key(keys[index] ?? String(index))
                .class("flex min-w-0 flex-wrap items-center gap-1.5")
                .children(
                  CommitInput(h, m, {
                    label: m(msg`Environment variable name ${{ number: index + 1 }}`),
                    value: variable.name,
                    mono: true,
                    disabled: locked,
                    onCommit: (value) => Msg.ChangedVariableName({ instanceId, index, value }),
                    width: "w-full sm:w-40",
                  }),
                  variable.sensitive
                    ? SecretSourceControl(h, m, {
                        slot: secretSlot(instanceId, "environment", `variable:${variable.name}`),
                        label: m(msg`Environment variable value ${{ number: index + 1 }}`),
                        value: variable.value,
                        configured:
                          variable.valueRedacted === true ||
                          (typeof variable.value === "string" && variable.value.length > 0),
                        placeholder: m(
                          msg({ context: "placeholder for an environment variable value" })`value`,
                        ),
                        environment,
                        references: true,
                        disabled: locked,
                        mono: true,
                        onValue: (value) => Msg.ChangedVariableValue({ instanceId, index, value }),
                        onSecret: (secret) =>
                          Msg.ChangedSecret({
                            instanceId,
                            target: "environment",
                            key: `variable:${variable.name}`,
                            secret,
                          }),
                        onClear: null,
                      })
                    : CommitInput(h, m, {
                        label: m(msg`Environment variable value ${{ number: index + 1 }}`),
                        value: typeof variable.value === "string" ? variable.value : "",
                        placeholder: "value",
                        disabled: locked,
                        onCommit: (value) => Msg.ChangedVariableValue({ instanceId, index, value }),
                      }),
                  Checkbox(h, {
                    key: `sensitive:${instanceId}:${keys[index] ?? index}`,
                    checked: variable.sensitive,
                    label: m(
                      msg`Mark environment variable ${{ name: variable.name }} as sensitive`,
                    ),
                    disabled: locked,
                    onCheckedChange: () => Msg.ToggledVariableSensitive({ instanceId, index }),
                  }),
                  h.span
                    .class("text-xs text-muted-foreground")
                    .children(
                      variable.sensitive
                        ? m(msg("Sensitive, stored separately"))
                        : m(msg("Plain text")),
                    ),
                  Button(h, {
                    variant: "ghost-destructive",
                    size: "icon-sm",
                    disabled: locked,
                    onPress: Msg.PressedRemoveVariable({ instanceId, index }),
                  })
                    .attr(
                      "aria-label",
                      m(msg`Remove environment variable ${{ name: variable.name }}`),
                    )
                    .children(Icons.trash(h, 12)),
                );
            }),
            draft
              ? h.div
                  .attr("role", "group")
                  .attr("aria-label", m(msg("New variable")))
                  .class("flex min-w-0 flex-wrap items-center gap-1.5")
                  .children(
                    Input(h, {
                      value: draft.name,
                      onUpdate: (value) => Msg.ChangedNewVariableName({ value }),
                      size: "sm",
                      width: "w-40",
                      monospace: true,
                    })
                      .attr(
                        "aria-label",
                        m(msg`Environment variable name ${{ number: variables.length + 1 }}`),
                      )
                      .attr("placeholder", "NAME")
                      .attr("spellcheck", "false"),
                    Input(h, {
                      value: draft.value,
                      onUpdate: (value) =>
                        Msg.ChangedNewVariableValue({ value: Redacted.make(value) }),
                      size: "sm",
                      width: "w-48",
                    })
                      .attr(
                        "aria-label",
                        m(msg`Environment variable value ${{ number: variables.length + 1 }}`),
                      )
                      .attr("type", draft.sensitive ? "password" : "text")
                      .attr("placeholder", "value"),
                    Checkbox(h, {
                      key: `new-variable-sensitive:${instanceId}`,
                      checked: draft.sensitive,
                      label: m(
                        msg`Mark environment variable ${{ name: draft.name || variables.length + 1 }} as sensitive`,
                      ),
                      onCheckedChange: () => Msg.ToggledNewVariableSensitive(),
                    }),
                    h.span
                      .class("text-xs text-muted-foreground")
                      .children(m(msg("Sensitive, stored separately"))),
                    Button(h, {
                      variant: "default",
                      size: "compact",
                      onPress: Msg.PressedSaveNewVariable(),
                    }).children(m(msg("Save variable"))),
                    Button(h, {
                      variant: "ghost-muted",
                      size: "compact",
                      onPress: Msg.PressedCancelNewVariable(),
                    }).children(m(msg("Cancel"))),
                  )
              : null,
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                variables.some((variable) => variable.valueRedacted === true)
                  ? m(
                      msg(
                        "Sensitive values are stored separately and never returned to the app. Enter a new value to rename a saved one or make it plain text.",
                      ),
                    )
                  : m(msg("Sensitive values are stored separately and never returned to the app.")),
              ),
          ),
    ],
  });
};

export const ModelsList = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  environment: AgentsEnvironment,
  settings: AgentsProviderSettings | null,
  model: ProvidersSettingsModel,
  /** The pushed provider's built-in models, with the options "Copy from…" copies. */
  builtInModels: ReadonlyArray<CopyFromModel> = [],
) => {
  const instanceId = row.instanceId;
  const hidden = environment.hiddenModels[instanceId] ?? [];
  const editing = model.customModelEdit?.instanceId === instanceId ? model.customModelEdit : null;
  const order = settings?.settings.providerModelPreferences?.[instanceId]?.modelOrder ?? [];
  const favorites = new Set(
    (settings?.settings.favorites ?? [])
      .filter((entry) => entry.provider === instanceId)
      .map((entry) => entry.model),
  );
  const all = displayModels(row, order);
  // apps/web's FILTER_THRESHOLD: a short list needs no filter.
  const showFilter = all.length > 8;
  const filter = showFilter ? model.modelFilter.trim() : "";
  const shown = filterModelEntries(all, filter);
  const builtIn = all.filter((entry) => !entry.isCustom);
  const allHidden = builtIn.length > 0 && builtIn.every((entry) => hidden.includes(entry.slug));
  const hiddenCount = builtIn.filter((entry) => hidden.includes(entry.slug)).length;
  const draft = model.customModelDraft?.instanceId === instanceId ? model.customModelDraft : null;
  const summary = [
    m(
      msg`${plural({ count: all.length }, { one: gtPart`${{ count: all.length }} model`, other: gtPart`${{ count: all.length }} models` })}`,
    ),
    favorites.size > 0
      ? m(
          msg`${plural({ count: favorites.size }, { one: gtPart`${{ count: favorites.size }} favorite`, other: gtPart`${{ count: favorites.size }} favorites` })}`,
        )
      : null,
    hiddenCount > 0
      ? m(
          msg`${plural({ count: hiddenCount }, { other: gtPart`${{ count: hiddenCount }} hidden` })}`,
        )
      : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  const groupOf = (entry: { readonly slug: string; readonly isCustom: boolean }) =>
    favorites.has(entry.slug)
      ? "favorite"
      : !entry.isCustom && hidden.includes(entry.slug)
        ? "hidden"
        : "visible";
  const grouped = [
    ...shown.filter((entry) => groupOf(entry) === "favorite"),
    ...shown.filter((entry) => groupOf(entry) === "visible"),
    ...shown.filter((entry) => groupOf(entry) === "hidden"),
  ];
  const groupLabel = (label: string, isFirst: boolean) =>
    h.div
      .class("px-2 pb-1.5 text-2xs text-muted-foreground", isFirst ? "pt-1" : "pt-5")
      .children(label);
  const ModelRow = (entry: (typeof grouped)[number], index: number) => {
    const isHidden = !entry.isCustom && hidden.includes(entry.slug);
    const isFavorite = favorites.has(entry.slug);
    const group = groupOf(entry);
    const sameGroup = grouped.filter((candidate) => groupOf(candidate) === group);
    const position = sameGroup.indexOf(entry);
    const rowElement = h.div
      .attr("data-model-slug", entry.slug)
      .class(
        "grid h-7 grid-cols-[1.5rem_minmax(0,1fr)_auto_minmax(5.5rem,auto)_auto] items-center gap-2 rounded-md px-2 transition-colors hover:bg-muted/30",
        isHidden ? "opacity-50" : "",
      )
      .children(
        Tooltip.Trigger(h, {
          key: `favorite:${entry.slug}`,
          label: isFavorite ? m(msg("Remove from favorites")) : m(msg("Add to favorites")),
          render: (trigger) =>
            Button(h, {
              variant: "ghost-muted",
              size: "icon-micro",
              element: trigger(h.button),
              onPress: Msg.ToggledModelFavorite({
                instanceId,
                model: entry.slug,
                favorite: !isFavorite,
              }),
            })
              .attr(
                "aria-label",
                isFavorite
                  ? m(msg`Remove ${{ name: entry.name }} from favorites`)
                  : m(msg`Add ${{ name: entry.name }} to favorites`),
              )
              .attr("aria-pressed", isFavorite ? "true" : "false")
              .children(
                h.span
                  .class("inline-flex", isFavorite ? "text-warning [&_svg]:fill-current" : "")
                  .children(LucideIcon(h, Star, { size: 12 })),
              ),
        }),
        h.span.class("flex min-w-0 items-baseline gap-2").children(
          h.span
            .attr(
              "title",
              entry.name === entry.slug
                ? bidiTitle(entry.name)
                : `${bidiTitle(entry.name)}\n${entry.slug}`,
            )
            .class("flex min-w-0 items-baseline gap-2 overflow-hidden")
            .children(
              h.span
                .class(
                  "max-w-full shrink-0 truncate text-xs",
                  isHidden ? "text-muted-foreground" : "text-foreground/90",
                )
                .attr("dir", "auto")
                .children(entry.name),
              entry.name !== entry.slug
                ? h.code
                    .class("truncate font-mono text-2xs text-muted-foreground/70")
                    .children(entry.slug)
                : null,
            ),
          entry.isCustom
            ? h.span
                .class("shrink-0 text-2xs text-muted-foreground/70")
                .children(m(msg({ context: "badge, user-added model" })`custom`))
            : null,
        ),
        h.span
          .class("text-2xs text-muted-foreground/70")
          .children(
            entry.fastMode ? h.span.class("hidden sm:inline").children(m(msg("Fast mode"))) : null,
          ),
        h.span.class("flex shrink-0 items-center justify-end gap-0.5").children(
          !isHidden && filter.length === 0
            ? [
                Tooltip.Trigger(h, {
                  key: `up:${entry.slug}`,
                  label: m(msg("Move up")),
                  render: (trigger) =>
                    Button(h, {
                      variant: "ghost-muted",
                      size: "icon-micro",
                      element: trigger(h.button),
                      disabled: position <= 0,
                      onPress: Msg.PressedMoveModel({
                        instanceId,
                        model: entry.slug,
                        direction: -1,
                      }),
                    })
                      .attr("aria-label", m(msg`Move ${{ name: entry.name }} up`))
                      .children(LucideIcon(h, ArrowUp, { size: 12 })),
                }),
                Tooltip.Trigger(h, {
                  key: `down:${entry.slug}`,
                  label: m(msg("Move down")),
                  render: (trigger) =>
                    Button(h, {
                      variant: "ghost-muted",
                      size: "icon-micro",
                      element: trigger(h.button),
                      disabled: position === sameGroup.length - 1,
                      onPress: Msg.PressedMoveModel({
                        instanceId,
                        model: entry.slug,
                        direction: 1,
                      }),
                    })
                      .attr("aria-label", m(msg`Move ${{ name: entry.name }} down`))
                      .children(LucideIcon(h, ArrowDown, { size: 12 })),
                }),
              ]
            : null,
          entry.isCustom
            ? Tooltip.Trigger(h, {
                key: `edit:${entry.slug}`,
                label: m(msg("Edit name and options")),
                render: (trigger) =>
                  Button(h, {
                    variant: "ghost-muted",
                    size: "icon-micro",
                    element: trigger(h.button),
                    onPress: Msg.PressedEditCustomModel({ instanceId, slug: entry.slug }),
                  })
                    .attr("aria-label", m(msg`Edit ${{ name: entry.slug }}`))
                    .children(LucideIcon(h, Pencil, { size: 12 })),
              })
            : null,
          entry.isCustom
            ? Tooltip.Trigger(h, {
                key: `remove:${entry.slug}`,
                label: m(msg("Remove custom model")),
                render: (trigger) =>
                  Button(h, {
                    variant: "ghost-muted",
                    size: "icon-micro",
                    element: trigger(h.button),
                    onPress: Msg.PressedRemoveCustomModel({ instanceId, slug: entry.slug }),
                  })
                    .attr("aria-label", m(msg`Remove ${{ name: entry.slug }}`))
                    .children(LucideIcon(h, X, { size: 12 })),
              })
            : null,
        ),
        h.span
          .attr(
            "title",
            entry.isCustom
              ? m(msg("Custom models are always shown in the picker"))
              : isHidden
                ? m(msg("Hidden from picker"))
                : m(msg("Shown in picker")),
          )
          .class("flex shrink-0 items-center")
          .children(
            Switch(h, {
              checked: !isHidden,
              size: "sm",
              disabled: entry.isCustom,
              label: m(msg`Show ${{ name: entry.name }} in the model picker`),
              onToggle: Msg.ToggledModelHidden({
                instanceId,
                model: entry.slug,
                hidden: !isHidden,
              }),
            }),
          ),
      );

    const startsGroup = index === 0 || groupOf(grouped[index - 1]!) !== group;
    return h.div.key(`${entry.slug}:group`).children(
      startsGroup && favorites.size > 0 && group === "favorite"
        ? groupLabel(m(msg("Favorites")), index === 0)
        : null,
      startsGroup && favorites.size > 0 && group === "visible"
        ? groupLabel(m(msg({ context: "group of all visible models" })`All`), index === 0)
        : null,
      startsGroup && group === "hidden"
        ? groupLabel(m(msg("Hidden from picker")), index === 0)
        : null,
      rowElement,
      entry.isCustom && editing?.draft.slug === entry.slug
        ? CustomModelEditor(h, m, {
            driver: row.driver,
            draft: editing.draft,
            error: editing.error,
            builtInModels,
          })
        : null,
    );
  };
  return h.div.class("px-3 py-3 sm:px-4").children(
    h.p
      .class("mb-3 text-xs text-muted-foreground")
      .children(
        m(
          msg(
            "Model preferences and custom models are saved on the selected environment and shared across connected devices.",
          ),
        ),
      ),
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      showFilter
        ? Input(h, {
            value: model.modelFilter,
            onUpdate: (value) => Msg.ChangedModelFilter({ value }),
            size: "sm",
            width: "w-56 max-w-full",
          })
            .attr("dir", "auto")
            .attr("aria-label", m(msg("Filter models")))
            .attr("placeholder", m(msg("Filter models")))
            .attr("spellcheck", "false")
            .on("keydown", ({ key, composing }) =>
              key === "Escape" && !composing && model.modelFilter !== ""
                ? Msg.ChangedModelFilter({ value: "" })
                : undefined,
            )
        : null,
      h.div.class("flex items-center gap-2").children(
        builtIn.length > 0
          ? Button(h, {
              variant: "ghost-muted",
              size: "xs",
              onPress: Msg.PressedSetAllModelsHidden({ instanceId, hidden: !allHidden }),
            }).children(allHidden ? m(msg("Enable all")) : m(msg("Disable all")))
          : null,
        h.span.class("text-xs text-muted-foreground").children(summary),
      ),
      draft === null && row.driver !== "antigravity"
        ? Button(h, {
            variant: "ghost-muted",
            size: "xs-multiline",
            onPress: Msg.PressedAddCustomModel({ instanceId }),
          })
            .attr("data-align", "end")
            .class("max-w-full")
            .children(LucideIcon(h, Plus, { size: 12 }), m(msg("Add custom model")))
        : null,
    ),
    h.div
      .class("mt-2 -mx-2 max-h-64 overflow-y-auto lg:max-h-none")
      .children(
        grouped.length === 0
          ? h.p
              .class("px-2 py-2 text-xs text-muted-foreground")
              .children(
                filter.length > 0
                  ? m(msg("No models match."))
                  : m(msg("No models reported for this provider yet.")),
              )
          : grouped.map((entry, index) => ModelRow(entry, index)),
      ),
    draft && row.driver !== "antigravity"
      ? h.div
          .attr("role", "group")
          .attr("aria-label", m(msg("Add custom model")))
          .class("mt-3 flex flex-col gap-2 sm:flex-row")
          .children(
            Input(h, {
              value: draft.slug,
              onUpdate: (value) => Msg.ChangedCustomModelSlug({ value }),
              size: "sm",
              invalid: Boolean(draft.error),
            })
              .attr("aria-label", m(msg("Model ID")))
              .attr("aria-describedby", draft.error ? customModelErrorId(instanceId) : undefined)
              .attr(
                "placeholder",
                isProviderDriverKind(row.driver)
                  ? CUSTOM_MODEL_PLACEHOLDERS[row.driver]
                  : "model-slug",
              )
              .attr("spellcheck", "false")
              .attr("autofocus", "")
              .on("keydown", ({ key, composing }) =>
                composing
                  ? undefined
                  : key === "Enter"
                    ? Msg.PressedSaveCustomModel()
                    : key === "Escape"
                      ? Msg.PressedCancelCustomModel()
                      : undefined,
              ),
            h.div.class("flex shrink-0 gap-2").children(
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: Msg.PressedSaveCustomModel(),
              }).children(m(msg({ context: "verb, adds a custom model" })`Add`)),
              Button(h, {
                variant: "ghost",
                size: "sm",
                onPress: Msg.PressedCancelCustomModel(),
              }).children(m(msg("Cancel"))),
            ),
          )
      : null,
    draft?.error && row.driver !== "antigravity"
      ? h.p
          .attr("id", customModelErrorId(instanceId))
          .attr("role", "alert")
          .class("mt-2 text-xs text-destructive")
          .children(draft.error)
      : null,
  );
};

/** apps/web's CUSTOM_MODEL_PLACEHOLDER_BY_KIND. */
const CUSTOM_MODEL_PLACEHOLDERS: Partial<Record<string, string>> = {
  codex: "gpt-6.7-codex-ultra-preview",
  claudeAgent: "claude-sonnet-5",
  cursor: "claude-sonnet-4-6",
  opencode: "openai/gpt-5",
  pi: "anthropic/claude-sonnet-5",
};

/** apps/web's ProviderAuthPlaintextChoice: may the provider save the sign-in in a plain file. */
export const PlaintextStorageChoice = <Message>(
  h: Html.H<Message>,
  m: M,
  size: "xs" | "sm",
  disabled: boolean,
  choose: (allow: boolean) => Message,
) =>
  h.div
    .class("flex flex-wrap items-center gap-2")
    .children(
      Button(h, { size, variant: "outline", disabled, onPress: choose(true) }).children(
        m(msg("Save without encryption")),
      ),
      Button(h, { size, variant: "ghost", disabled, onPress: choose(false) }).children(
        m(msg("Don't save")),
      ),
    );

const AuthFlow = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  model: ProvidersSettingsModel,
  environmentLabel: string,
) => {
  const state = model.auth[row.instanceId];
  if (!state) return null;
  const instanceId = row.instanceId;
  const pending = model.authPending === instanceId;
  if (state.interactionType === "terminal" && state.flowId && state.interactionId) {
    const failure = model.terminalError[instanceId];
    return h.div.class("py-2").children(
      h.div
        .key(`auth-terminal:${state.flowId}:${state.interactionId}`)
        .attr("aria-label", m(msg("Provider sign-in terminal")))
        .class("relative h-64 overflow-hidden rounded-md border border-border")
        .onMount(
          MountProviderAuthTerminal({
            instanceId,
            flowId: state.flowId,
            interactionId: state.interactionId,
            output: state.terminalOutput ?? "",
            outputOffset: state.terminalOutputOffset ?? null,
          }).pipe(Mount.map((reason) => Msg.FailedAuthTerminal({ instanceId, reason }))),
        ),
      failure === undefined
        ? null
        : h.p
            .attr("role", "alert")
            .class("text-destructive")
            .children(
              failure === "load"
                ? m(msg("Could not load the sign-in terminal. Cancel and retry sign-in."))
                : m(msg("The provider sign-in terminal is no longer available.")),
            ),
    );
  }
  if (state.interactionType === "credentials") {
    const values = model.credentialValues[instanceId] ?? {};
    return h.div
      .attr("role", "group")
      .attr("aria-label", m(msg("Sign-in credentials")))
      .class("mt-3 grid max-w-md gap-2 pb-2")
      .children(
        (state.credentialFields ?? []).map((field) =>
          h.label
            .key(field.name)
            .class("grid gap-1 text-xs")
            .children(
              h.span.class("font-medium text-foreground").children(field.label),
              Input(h, {
                value: values[field.name] ?? "",
                onUpdate: (value) =>
                  Msg.ChangedCredentialValue({
                    instanceId,
                    name: field.name,
                    value: Redacted.make(value),
                  }),
                size: "sm",
              })
                .attr("type", field.secret ? "password" : "text")
                .attr("autocomplete", "off"),
            ),
        ),
        h.div.class("flex justify-end").children(
          Button(h, {
            variant: "default",
            size: "compact",
            disabled: pending,
            onPress: Msg.PressedSubmitCredentials({ instanceId }),
          }).children(m(msg("Connect"))),
        ),
      );
  }
  if (state.interactionType === "plaintextStorage") {
    const question = m(
      plaintextStorageQuestion(row.live?.displayName ?? row.driver, environmentLabel),
    );
    return h.div.class("grid gap-2 py-2 text-sm text-muted-foreground").children(
      h.p.attr("dir", textDirection(question)).children(question),
      PlaintextStorageChoice(h, m, "sm", pending, (allow) =>
        Msg.PressedPlaintextStorageChoice({ instanceId, allow }),
      ),
    );
  }
  if (state.interactionType === "browser" || (state.url !== null && state.phase === "waiting")) {
    // Claude Code's remote sign-in ends on claude.ai's code page, not a localhost URL.
    const claude = row.driver === "claudeAgent";
    const label = claude
      ? m(msg("Paste the code"))
      : m(msg("If the final localhost page does not load, paste its full URL here."));
    return h.div.class("mt-3 grid max-w-xl gap-1.5 pb-2 text-xs").children(
      h.p.class("text-muted-foreground").children(label),
      h.div.class("flex gap-2").children(
        Input(h, {
          value: model.callbackUrl[instanceId] ?? "",
          onUpdate: (value) => Msg.ChangedCallbackUrl({ instanceId, value: Redacted.make(value) }),
          size: "sm",
          width: "flex-1",
        })
          .attr("type", claude ? "password" : "url")
          .attr("autocomplete", "off")
          .attr("aria-label", label)
          .attr("placeholder", claude ? undefined : "http://localhost:…"),
        Button(h, {
          variant: "outline",
          size: "compact",
          disabled: pending || (model.callbackUrl[instanceId] ?? "").trim().length === 0,
          onPress: Msg.PressedSubmitCallbackUrl({ instanceId }),
        }).children(m(msg("Continue"))),
      ),
    );
  }
  return null;
};

/** The facts client-runtime's account wording reads, from the server's last report. */
const accountFactsOf = (live: AgentsLiveProvider) => ({
  driver: live.driver,
  displayName: live.displayName ?? undefined,
  enabled: live.enabled,
  installed: live.installed,
  status: live.status,
  auth: { status: live.authStatus, ...(live.authType === null ? {} : { type: live.authType }) },
  // The projection keeps only a yes; the row shows only where sign-in is offered or an ACP agent.
  ...(live.canAuthenticate
    ? { setup: { canAuthenticate: true, canInstall: live.canInstall === true } }
    : {}),
});

export const AccountRow = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  model: ProvidersSettingsModel,
  label: string,
  signInPlace: string | null,
) => {
  const live = row.live!;
  const instanceId = row.instanceId;
  const state = model.auth[instanceId];
  const provider = accountFactsOf(live);
  const usesCredentials = providerUsesCredentials(provider);
  const flow = state === undefined ? null : { phase: state.phase, methods: state.methods };
  const active =
    state !== undefined &&
    (state.phase === "starting" || state.phase === "waiting" || state.phase === "verifying");
  const signedIn = live.authStatus === "authenticated" || state?.phase === "succeeded";
  const pending = model.authPending === instanceId;
  const methods = state?.methods ?? [];
  const description = active
    ? state.phase === "starting"
      ? (state.message ?? (usesCredentials ? m(msg("Connecting…")) : m(msg("Starting sign-in…"))))
      : ((state.interactionType ? null : state.message) ??
        (state.phase === "verifying"
          ? usesCredentials
            ? m(msg("Checking credentials and loading models…"))
            : m(msg("Checking your account…"))
          : state.interactionType === "terminal"
            ? m(msg("Complete sign-in in the terminal below."))
            : state.interactionType === "credentials"
              ? m(msg("Enter your credentials below."))
              : state.interactionType === "plaintextStorage"
                ? m(msg("Choose how to save your sign-in below."))
                : m(msg("Finish signing in in your browser."))))
    : signedIn
      ? live.authEmail
        ? m(msg`Signed in as ${{ email: live.authEmail }}`)
        : m(msg("Signed in."))
      : providerAccountStatus(
          provider,
          flow,
          {
            discovering: isDiscoveringSignInMethods(provider, flow),
            environment: signInPlace,
          },
          m,
        );
  return Settings.Row(h, {
    title: m(msg("Account")),
    description,
    status: [
      state?.phase === "failed" && state.message
        ? h.span.class("block text-destructive").children(state.message)
        : null,
      active && state.userCode
        ? h.span
            .class("block")
            .children(
              m(msg({ context: "device sign-in code label" })`Code:`),
              " ",
              h.code.class("font-mono text-foreground").children(state.userCode),
            )
        : null,
      ...methods
        .filter((method) => method.canRemove)
        .map((method) =>
          h.span
            .key(method.id)
            .class("mt-1 flex items-center gap-2")
            .children(
              h.span.children(
                method.accountEmail ? `${method.name} · ${method.accountEmail}` : method.name,
              ),
              Button(h, {
                variant: "ghost-destructive",
                size: "micro",
                disabled: pending,
                onPress: Msg.PressedRemoveAuthMethod({ instanceId, methodId: method.id }),
              }).children(m(msg("Remove"))),
            ),
        ),
    ],
    control: active
      ? [
          state.url
            ? LinkButton(h, { href: state.url, variant: "outline", size: "compact" })
                .on("click", Msg.PressedOpenSignIn({ instanceId }))
                .children(Icons.externalLink(h, 12), m(msg("Open browser")))
            : null,
          // apps/web's CopySignInLinkButton: a copied link still records consent, as opening it does.
          state.url
            ? CopyButton(h, {
                key: `copy-sign-in:${instanceId}`,
                text: state.url,
                label: m(msg("Copy sign-in link")),
                iconOnly: true,
                size: "icon-sm",
                disabled: pending,
                onCopied: Msg.PressedOpenSignIn({ instanceId }),
                onFailed: () => Msg.FailedCopySignInLink(),
              })
            : null,
          Button(h, {
            variant: "ghost-muted",
            size: "compact",
            disabled: pending,
            onPress: Msg.PressedCancelSignIn({ instanceId }),
          })
            .attr("aria-label", m(msg("Cancel sign-in")))
            .children(m(msg("Cancel"))),
        ]
      : signedIn
        ? [AccountMenu(h, m, row, model, methods)]
        : [
            methods.length > 1
              ? SettingsSelect(h, {
                  key: `auth-method:${instanceId}`,
                  label: m(msg("Sign-in method")),
                  value: model.authMethod[instanceId] ?? "",
                  options: [
                    { value: "", label: m(msg("Provider default")) },
                    ...methods.map((method) => ({ value: method.id, label: method.name })),
                  ],
                  onChange: (methodId) => Msg.ChangedAuthMethod({ instanceId, methodId }),
                  width: "w-auto min-w-44!",
                })
              : null,
            live.canAuthenticate
              ? Button(h, {
                  variant: "outline",
                  size: "compact",
                  disabled: pending || !row.enabled,
                  onPress: Msg.PressedSignIn({ instanceId }),
                }).children(m(msg("Sign in")))
              : live.documentationUrl
                ? LinkButton(h, {
                    href: live.documentationUrl,
                    variant: "outline",
                    size: "compact",
                  }).children(m(msg("Open docs")))
                : null,
          ],
    children: active ? [AuthFlow(h, m, row, model, label)] : [],
  });
};

/** apps/web's ProviderAccountMenu: switches or signs out of the account that is signed in. */
const AccountMenu = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  model: ProvidersSettingsModel,
  methods: ReadonlyArray<{ readonly id: string; readonly name: string }>,
) => {
  const live = row.live!;
  const instanceId = row.instanceId;
  const pending = model.authPending === instanceId;
  const switchLabel =
    live.canAuthenticate && live.enabled && live.installed
      ? providerUsesCredentials(accountFactsOf(live))
        ? m(msg("Reconnect"))
        : m(msg("Switch account"))
      : null;
  const canSignOut = live.canLogout;
  const blocked = canSignOut ? null : live.signOutBlocked;
  if (switchLabel === null && !canSignOut) return null;
  if (switchLabel === null || (!canSignOut && blocked === null && methods.length <= 1)) {
    return Button(h, {
      variant: "outline",
      size: "sm",
      disabled: pending,
      onPress:
        switchLabel === null
          ? Msg.PressedSignOut({ instanceId })
          : Msg.PressedSignIn({ instanceId }),
    }).children(
      pending ? Spinner(h, { size: 12, resolve: m }) : null,
      switchLabel ?? m(msg("Sign out")),
    );
  }
  const switchItems =
    methods.length > 1
      ? methods.map((method) => ({ value: `method:${method.id}`, label: method.name }))
      : [{ value: "switch", label: switchLabel }];
  return Menu.Root(h, {
    key: `provider-account-menu-${instanceId}`,
    props: {
      open: model.accountMenu === instanceId,
      items: [
        ...switchItems.map((item) => ({ ...item, disabled: pending })),
        ...(canSignOut || blocked !== null
          ? [{ value: "sign-out", label: m(msg("Sign out")), disabled: pending || !canSignOut }]
          : []),
      ],
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => Msg.ToggledAccountMenu({ instanceId }),
      onClose: () => Msg.ToggledAccountMenu({ instanceId: null }),
      onPick: (value) =>
        value === "switch"
          ? Msg.PressedSignIn({ instanceId })
          : value === "sign-out"
            ? Msg.PressedSignOut({ instanceId })
            : value.startsWith("method:")
              ? Msg.PressedSignInWith({ instanceId, methodId: value.slice("method:".length) })
              : undefined,
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          size: "sm",
          variant: "outline",
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", m(msg("Manage account")))
          .children(
            m(msg({ context: "button, opens a menu for the signed-in account" })`Manage`),
            pending
              ? Spinner(h, { size: 12, resolve: m })
              : LucideIcon(h, ChevronDown, { size: 14 }),
          ),
        Menu.Popup(h, menu).children(
          methods.length > 1
            ? h.div
                .attr("data-slot", "menu-label")
                .class("px-2 py-1.5 text-xs font-medium text-muted-foreground")
                .children(switchLabel)
            : null,
          switchItems.map((item) =>
            Menu.Item(h, menu, { value: item.value }).key(item.value).children(item.label),
          ),
          canSignOut || blocked !== null ? Menu.Separator(h, menu) : null,
          canSignOut
            ? Menu.Item(h, menu, { value: "sign-out", variant: "destructive" })
                .key("sign-out")
                .children(m(msg("Sign out")))
            : blocked !== null
              ? // The disabled item says why on hover, as apps/web's tooltip does.
                h.div.attr("title", m(blocked)).children(
                  Menu.Item(h, menu, { value: "sign-out", variant: "destructive" })
                    .key("sign-out")
                    .attr("aria-description", m(blocked))
                    .children(m(msg("Sign out"))),
                )
              : null,
        ),
      ),
  });
};

const INSTALL_RUNNING = new Set(["downloading", "extracting", "verifying"]);

const customModelErrorId = (instanceId: string) => `custom-model-error-${instanceId}`;

const megabytes = (m: M, bytes: number) =>
  new Intl.NumberFormat(localeOf(m), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(
    bytes / 1_000_000,
  );

/** apps/web ProviderSetupSection's first row: the machine that runs this provider. */
export const MachineRow = (
  h: H,
  m: M,
  row: AgentsProviderRow,
  environmentLabel: string,
  offerEnable: boolean,
) =>
  Settings.Row(h, {
    title: m(msg("Environment")),
    description: m(msg("Device that runs this provider.")),
    control: h.div.class("flex min-w-0 flex-col gap-2 sm:items-end").children(
      h.span
        .class("text-muted-foreground [overflow-wrap:anywhere]")
        .attr("dir", textDirection(environmentLabel))
        .children(environmentLabel),
      offerEnable && !row.enabled
        ? Button(h, {
            variant: "outline",
            size: "sm",
            onPress: Msg.ToggledProviderEnabled({ instanceId: row.instanceId, enabled: true }),
          }).children(m(msg`Enable ${{ name: row.driverLabel }}`))
        : null,
    ),
  });

export const InstallRow = (h: H, m: M, row: AgentsProviderRow, model: ProvidersSettingsModel) => {
  const state = model.install[row.instanceId];
  const running = state !== undefined && INSTALL_RUNNING.has(state.phase);
  const name = row.driverLabel;
  // apps/web: a custom binary path is kept, so there is nothing to install over it.
  const binaryPath = configValue(row.instance.config, "binaryPath");
  const usesCustomBinary = typeof binaryPath === "string" && binaryPath.trim() !== "";
  const installed = row.live?.installed === true;
  // client-runtime's isProviderCheckPending: until its first check (also after a settings change)
  // a provider reads as not installed, though nothing is known yet.
  const checking =
    row.live !== undefined &&
    !installed &&
    row.live.status === "warning" &&
    row.live.authStatus === "unknown";
  const canInstall = row.live?.canInstall === true && !usesCustomBinary && !checking;
  // apps/web's ProviderInstallationRow: a working program's reinstall waits in the provider's menu.
  if (installed && !running && state?.phase !== "failed") return null;
  // Antigravity can also download a runtime T3 Code manages, next to a CLI on PATH. The vendor
  // scripts (Claude Code, and Codex outside ChatGPT account mode) stop at an installed CLI.
  const offersInstall =
    row.driver === "antigravity" ||
    !installed ||
    (state?.installedVersion != null && row.driver !== "claudeAgent" && row.driver !== "codex");
  const description = running
    ? state.phase === "downloading"
      ? state.totalBytes === null
        ? m(msg`Downloading ${{ downloaded: megabytes(m, state.downloadedBytes) }} MB.`)
        : m(
            msg`Downloading ${{ downloaded: megabytes(m, state.downloadedBytes) }} MB of ${{ total: megabytes(m, state.totalBytes) }} MB.`,
          )
      : state.phase === "extracting"
        ? m(msg`Extracting ${{ name }}.`)
        : m(msg`Checking ${{ name }}.`)
    : state?.phase === "failed"
      ? (state.message ?? m(msg("Install failed.")))
      : checking
        ? m(msg`Checking ${{ name }}.`)
        : usesCustomBinary
          ? m(msg("Uses the custom binary path below. Installation keeps that path."))
          : !installed && !canInstall
            ? m(
                msg(
                  "Automatic installation unavailable. Set a binary path or use another environment.",
                ),
              )
            : installed
              ? state?.installedVersion
                ? m(msg`Managed by T3 Code · v${{ version: state.installedVersion }}.`)
                : m(msg("Installed."))
              : m(msg`Install and manage ${{ name }}.`);
  const note =
    !canInstall || row.live?.managedRuntime === true
      ? null
      : vendorInstallerNote(
          { driver: ProviderDriverKind.make(row.driver), installed },
          state === undefined ? null : { canRemove: state.canRemove === true },
        );
  const installerNote = note === null ? null : m(note);
  return Settings.Row(h, {
    title: m(msg("Install")),
    description,
    status:
      installerNote === null
        ? null
        : h.span
            .class("block text-muted-foreground")
            .attr("dir", textDirection(installerNote))
            .children(installerNote),
    control: running
      ? Button(h, {
          variant: "ghost-muted",
          size: "compact",
          onPress: Msg.PressedCancelInstall({ instanceId: row.instanceId }),
        }).children(m(msg("Cancel")))
      : !canInstall || !offersInstall
        ? null
        : Button(h, {
            variant: installed ? "outline" : "default",
            size: "compact",
            onPress: Msg.PressedInstall({ instanceId: row.instanceId }),
          }).children(installed ? m(msg("Reinstall")) : m(msg`Install ${{ name }}`)),
  });
};
