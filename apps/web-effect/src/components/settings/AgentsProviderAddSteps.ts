import {
  isConfiguredAcpRegistryAgent,
  isFirstClassAcpAgent,
} from "@t3tools/client-runtime/acp-agents";
import type * as Html from "effect/ui/html/Html";
import { ChevronDown, ExternalLink, Lock, LockOpen, Plus, Search, X } from "lucide";
import * as Redacted from "effect/Redacted";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH,
  officialAcpRegistryIconUrlForAgentId,
  resolveOfficialAcpRegistryIconUrl,
} from "@t3tools/contracts/acpRegistry";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";

import {
  Alert,
  AlertDescription,
  AlertLayout,
  Button,
  Input,
  InputGroup,
  LinkButton,
  LucideIcon,
  Menu,
  Settings,
  Spinner,
  Switch,
  Textarea,
  Tooltip,
} from "../../ui/index.ts";
import { AccentColorPicker } from "./AccentColorPicker.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import {
  isVariableName,
  managedLocks,
  runtimeFields,
  type AgentsRuntimeField,
  type ProviderClientDefinition,
} from "./AgentsProviderLogic.ts";
import type { AgentsAcpAgent } from "../../domain/settings/AgentsProvidersModel.ts";
import {
  ProvidersSettingsMessage as Msg,
  type ProvidersSettingsMessage,
  type ProvidersSettingsModel,
} from "./AgentsProvidersState.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { SecretSourceInput, SecretSourcePicker } from "./SecretSourceInput.ts";

/** The row's source: the one picked beside the name, else its saved reference's. */
const sourceOf = (variable: ProvidersSettingsModel["addVariables"][number]) =>
  variable.source !== undefined
    ? variable.source
    : typeof variable.value === "string"
      ? null
      : variable.value.provider;

// apps/web's AddProviderInstanceDialog Config step, accent picker and AcpRegistrySearchStep.

type H = Html.H<ProvidersSettingsMessage>;
type Draft = ProvidersSettingsModel["addConfig"];

export const ACP_REGISTRY_DRIVER = "acpRegistry";

export const LOCAL_ACP_DRAFT: Draft = { source: "local" };

const fieldInvalid = (field: AgentsRuntimeField, value: Draft[string] | undefined) =>
  typeof value === "string" && value.trim().length > 0 && !field.secret && !field.accepts(value);

/** apps/web's ProviderEnvironmentSection: a row with no valid name is not saved, so it blocks adding. */
export const variableBlocksSave = (variable: ProvidersSettingsModel["addVariables"][number]) =>
  !isVariableName(variable.name) &&
  (variable.name.trim().length > 0 || variable.value !== "" || !variable.sensitive);

/** The first Config field whose typed value its schema rejects, or null. */
export function invalidDraftField(
  definition: ProviderClientDefinition | undefined,
  draft: Draft,
): string | null {
  return (
    runtimeFields(definition, draft).find((field) => fieldInvalid(field, draft[field.key]))?.key ??
    null
  );
}

/** The instance config the wizard saves: blank text and default switches are left out. */
export function draftConfig(
  definition: ProviderClientDefinition | undefined,
  draft: Draft,
): Record<string, unknown> {
  const fields = new Map(runtimeFields(definition, draft).map((field) => [field.key, field]));
  const config: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft)) {
    const field = fields.get(key);
    const omit = (field?.clearWhenEmpty ?? "omit") === "omit";
    if (typeof value === "string") {
      if (!omit || value.trim().length > 0) config[key] = value.trim();
    } else if (!omit || value !== (field?.defaultBooleanValue ?? false)) {
      config[key] = value;
    }
  }
  if (definition?.driverKind === "acpRegistry" && draft["source"] === "local") {
    config["source"] = "local";
    config["commandArgs"] = [];
  }
  return config;
}

const textValue = (draft: Draft, key: string) => {
  const raw = draft[key];
  return typeof raw === "string" ? raw.trim() : "";
};

/** An agent from the registry needs one picked before its Details. */
export function acpSelectionError(model: ProvidersSettingsModel, m: M): string | null {
  return model.addDriver === ACP_REGISTRY_DRIVER &&
    model.addAcpMode === null &&
    model.addAcpAgent === null
    ? m(msg("Choose an agent first."))
    : null;
}

/** apps/web's requiredProblem: the field an agent set up by hand can't start without. */
export function acpRequiredError(model: ProvidersSettingsModel, m: M): string | null {
  if (model.addDriver !== ACP_REGISTRY_DRIVER || model.addAcpMode === null) return null;
  return model.addAcpMode === "local"
    ? textValue(model.addConfig, "commandPath").length > 0
      ? null
      : m(msg("Enter the command that starts the agent."))
    : textValue(model.addConfig, "agentId").length > 0
      ? null
      : m(msg`Enter the agent's ID as the ACP Registry lists it, such as ${{ example: "devin" }}.`);
}

const PROVIDER_STEP = msg({ context: "wizard step" })`Provider`;
const DETAILS_STEP = msg({ context: "wizard step" })`Details`;
export const ADD_STEPS = [PROVIDER_STEP, DETAILS_STEP];

export type AddWizardNavigation =
  | { readonly kind: "navigate"; readonly step: number }
  | { readonly kind: "blocked"; readonly step: number };

/** apps/web's resolveWizardNavigation: forward moves stop at the first step whose check fails. */
export function resolveAddNavigation(
  current: number,
  requested: number,
  stepCount: number,
  checks: { readonly selectionError: string | null; readonly instanceIdError: string | null },
): AddWizardNavigation {
  const last = Math.max(0, stepCount - 1);
  const target = Math.max(0, Math.min(last, requested));
  if (checks.selectionError !== null && current <= 0 && target > 0) {
    return { kind: "blocked", step: 0 };
  }
  if (checks.instanceIdError !== null && current <= 1 && target > 1) {
    return { kind: "blocked", step: Math.min(1, last) };
  }
  return { kind: "navigate", step: target };
}

/** What each finished step chose, read out in the step's label (apps/web's step summaries). */
export function addStepSummaries(
  model: ProvidersSettingsModel,
  driverLabel: string,
  m: M,
): ReadonlyArray<string | null> {
  if (model.addDriver !== ACP_REGISTRY_DRIVER) return [driverLabel, null];
  return [
    model.addAcpMode === "local"
      ? m(msg("Local command"))
      : model.addAcpMode === "manual"
        ? m(msg("Registry ID"))
        : (model.addAcpAgent?.name ?? null),
    null,
  ];
}

const fieldControl = (
  h: H,
  m: M,
  field: AgentsRuntimeField,
  value: Draft[string] | undefined,
  locked: boolean,
) => {
  const key = field.key;
  if (field.control === "switch") {
    const checked = typeof value === "boolean" ? value : field.defaultBooleanValue;
    return Switch(h, {
      checked,
      label: field.label,
      disabled: locked,
      onToggle: Msg.ToggledAddConfigField({ key, value: !checked }),
    });
  }
  if (field.control === "select") {
    return SettingsSelect(h, {
      key: `add-config:${key}`,
      label: field.label,
      disabled: locked,
      value:
        typeof value === "string" && value.length > 0 ? value : (field.options[0]?.value ?? ""),
      options: field.options,
      onChange: (next) =>
        Msg.ChangedAddConfigField({ key, value: next === field.options[0]?.value ? "" : next }),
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
      .on("input", ({ value: next }) => Msg.ChangedAddConfigField({ key, value: next }));
  }
  return Input(h, {
    value: typeof value === "string" ? value : "",
    onUpdate: (next) => Msg.ChangedAddConfigField({ key, value: next }),
    size: "sm",
    width: "w-full @min-[32rem]/settings-row:w-56",
    invalid: fieldInvalid(field, value),
    disabled: locked,
  })
    .attr("type", field.control === "password" ? "password" : "text")
    .attr("aria-label", field.label)
    .attr("placeholder", field.placeholder ?? "")
    .attr("spellcheck", "false")
    .attr("autocomplete", "off");
};

/** apps/web's SecretSettingsControl: a typed key or a secret provider's reference, and Clear. */
const SecretConfigControl = (
  h: H,
  m: M,
  field: AgentsRuntimeField,
  value: Draft[string] | undefined,
  locked: boolean,
  environment: AgentsEnvironment,
) => {
  const key = field.key;
  const reference = isSecretReference(value) ? value : null;
  const configured = reference !== null || (typeof value === "string" && value.length > 0);
  return h.div
    .class("flex w-full min-w-0 items-start gap-2 @min-[32rem]/settings-row:w-80")
    .children(
      h.div.class("min-w-0 flex-1").children(
        SecretSourceInput(h, {
          key: `add-config-secret:${key}`,
          props: {
            value: reference ?? "",
            configured: reference === null && configured,
            sources: environment.secretSources,
            canCheck: environment.secretSourceCheck,
            label: field.label,
            disabled: locked,
          },
          onEmit: {
            ChangedValue: () => undefined,
            CommittedValue: ({ value: next }) =>
              Msg.ChangedAddConfigSecret({ key, value: Redacted.make(next) }),
            ChangedSecret: ({ secret }) => Msg.ChangedAddConfigSecretReference({ key, secret }),
            ChangedValidity: () => undefined,
          },
        }),
      ),
      configured
        ? Button(h, {
            variant: "ghost-destructive",
            size: "icon-sm",
            disabled: locked,
            onPress: Msg.ChangedAddConfigSecretReference({ key, secret: null }),
          })
            .attr("aria-label", m(msg`Clear ${{ field: field.label }}`))
            .children(LucideIcon(h, X, { size: 14 }))
        : null,
    );
};

/** The driver's settings form over the wizard's draft config. */
export const AddConfigFields = (
  h: H,
  m: M,
  definition: ProviderClientDefinition | undefined,
  draft: Draft,
  policy: ManagedPolicySummary | null,
  attempted: boolean,
  environment: AgentsEnvironment,
  /** Only these fields, in the definition's order; every field when absent. */
  keys?: ReadonlyArray<string>,
) => {
  const locks = definition ? managedLocks(policy, definition.driverKind) : null;
  const fields = runtimeFields(definition, draft, m).filter(
    (field) => keys === undefined || keys.includes(field.key),
  );
  return fields.map((field) => {
    const locked = locks?.configKeys.has(field.key) === true;
    const value = draft[field.key];
    if (field.secret) {
      return h.div.key(field.key).children(
        Settings.Row(h, {
          title: field.label,
          description: field.description ?? undefined,
          status: locked ? locks!.reason : undefined,
          controls: [SecretConfigControl(h, m, field, value, locked, environment)],
        }),
      );
    }
    return h.div.key(field.key).children(
      Settings.Row(h, {
        title: field.label,
        description: field.description ?? undefined,
        status: locked
          ? locks!.reason
          : attempted && fieldInvalid(field, value)
            ? h.span
                .attr("role", "alert")
                .class("text-destructive")
                .children(m(msg("Enter a valid value.")))
            : undefined,
        control: fieldControl(h, m, field, value, locked),
      }),
    );
  });
};

/** apps/web's ProviderAccentColorPicker (inline), for the instance being added. */
export const AddAccentColorPicker = (h: H, displayName: string, value: string) =>
  AccentColorPicker(h, {
    key: "add-accent-color",
    props: { displayName, value, id: "add-provider-accent" },
    onEmit: ({ value: next }) =>
      next === "" ? Msg.PressedClearAddAccentColor() : Msg.ChangedAddAccentColor({ value: next }),
  });

/** The allowlisted registry CDN icon for an agent, or null for the ACP Registry mark. */
export const acpAgentIconUrl = (agent: Pick<AgentsAcpAgent, "id" | "icon">) =>
  resolveOfficialAcpRegistryIconUrl(agent.icon) ??
  resolveOfficialAcpRegistryIconUrl(officialAcpRegistryIconUrlForAgentId(agent.id));

const AgentIcon = (h: H, agent: AgentsAcpAgent) => {
  const url = acpAgentIconUrl(agent);
  return url === null
    ? ProviderIcon(h, { driver: ACP_REGISTRY_DRIVER, displayName: agent.name, size: 24 })
    : h.img
        .attr("src", url)
        .attr("alt", "")
        .attr("referrerpolicy", "no-referrer")
        .class("size-6 shrink-0 rounded-md");
};

/** apps/web's AcpRegistrySearchStep: "More agents", under the provider tiles. */
export const AcpRegistryStep = (
  h: H,
  m: M,
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment,
  search: {
    readonly agents: ReadonlyArray<AgentsAcpAgent> | null;
    readonly refreshing: boolean;
    readonly error: string | null;
    readonly canManage: boolean;
  },
) => {
  const results = search.agents?.filter((agent) => !isFirstClassAcpAgent(agent)) ?? null;
  const busy = model.acpPreparing !== null;
  const initial = results === null && search.error === null;
  return h.section
    .class("grid gap-3")
    .attr("aria-labelledby", "acp-registry-search-heading")
    .children(
      h.div.class("flex items-start justify-between gap-3").children(
        h.div.class("min-w-0").children(
          h.h3
            .attr("id", "acp-registry-search-heading")
            .class("text-sm font-medium text-foreground")
            .children(m(msg("More agents"))),
          h.p
            .class("mt-0.5 text-xs text-muted-foreground")
            .children(m(msg("Agents from the ACP Registry, an open list of coding agents."))),
        ),
        Menu.Root(h, {
          key: "acp-manual-setup",
          props: {
            open: model.addManualMenuOpen,
            items: [
              { value: "local", label: m(msg("Run a local command")) },
              { value: "manual", label: m(msg("Enter a registry ID")) },
            ],
            side: "bottom",
            align: "end",
          },
          onEmit: Menu.events(h, {
            onOpen: () => Msg.ToggledAcpManualMenu({ open: true }),
            onClose: () => Msg.ToggledAcpManualMenu({ open: false }),
            onPick: (value) =>
              value === "local"
                ? Msg.PressedAcpLocal()
                : value === "manual"
                  ? Msg.PressedAcpManual()
                  : undefined,
          }),
          view: (menu) =>
            h.div.class("contents").children(
              Button(h, {
                variant: "outline",
                size: "sm",
                disabled: busy,
                element: menu.trigger({ element: h.button }),
              }).children(m(msg("Set up manually")), LucideIcon(h, ChevronDown, { size: 14 })),
              Menu.Popup(h, menu).children(
                Menu.Item(h, menu, { value: "local" })
                  .key("local")
                  .children(m(msg("Run a local command"))),
                Menu.Item(h, menu, { value: "manual" })
                  .key("manual")
                  .children(m(msg("Enter a registry ID"))),
              ),
            ),
        }),
      ),
      InputGroup.Root(h, { size: "sm" }).children(
        InputGroup.Addon(h).children(LucideIcon(h, Search, { size: 16 })),
        InputGroup.Input(h, {
          value: model.acpQuery,
          onUpdate: (value) =>
            Msg.ChangedAcpQuery({ value: value.slice(0, ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH) }),
          disabled: busy,
        })
          .attr("type", "text")
          .attr("role", "searchbox")
          .attr("maxlength", String(ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH))
          .attr("aria-label", m(msg("Search ACP Registry")))
          .attr("placeholder", m(msg("Search agents…")))
          .attr("enterkeyhint", "search")
          // Escape clears the query first.
          .on(
            "keydown",
            ({ key, composing }) =>
              key === "Escape" && !composing && model.acpQuery !== ""
                ? Msg.ChangedAcpQuery({ value: "" })
                : undefined,
            { preventDefault: true },
          ),
      ),
      h.div
        .attr("role", "status")
        .class("sr-only")
        .children(
          initial
            ? m(msg("Searching the ACP Registry."))
            : search.refreshing && results !== null
              ? m(msg("Refreshing ACP Registry results."))
              : results === null
                ? ""
                : m(
                    msg`${plural({ count: results.length }, { one: part`${{ count: results.length }} compatible agent found.`, other: part`${{ count: results.length }} compatible agents found.` })}`,
                  ),
        ),
      search.error === null
        ? null
        : Alert(h, { variant: "error" })
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(
              AlertLayout(h, {
                content: [AlertDescription(h).children(search.error)],
                action: Button(h, {
                  size: "xs",
                  variant: "outline",
                  disabled: search.refreshing,
                  onPress: Msg.PressedRetryAcpSearch(),
                }).children(m(msg("Try again"))),
              }),
            ),
      initial
        ? h.div
            .class("flex min-h-28 items-center justify-center gap-2 text-sm text-muted-foreground")
            .children(
              h.span.attr("aria-hidden", "true").class("inline-flex").children(Spinner(h)),
              m(msg("Loading agents…")),
            )
        : null,
      results === null
        ? null
        : results.length === 0
          ? h.div
              .class(
                "flex min-h-28 flex-col items-center justify-center rounded-2xl border border-dashed px-4 text-center",
              )
              .children(
                h.p.class("text-sm font-medium").children(m(msg("No compatible agents found"))),
                h.p
                  .class("mt-1 text-xs text-muted-foreground")
                  .children(m(msg("Try a broader search."))),
              )
          : h.div.children(
              results.map((agent) =>
                AgentRow(h, m, agent, {
                  added: isConfiguredAcpRegistryAgent(environment.providerInstances, agent.id),
                  preparing: model.acpPreparing === agent.id,
                  canAdd: search.canManage && !busy,
                  error:
                    model.acpPrepareError?.agentId === agent.id
                      ? model.acpPrepareError.message
                      : null,
                }),
              ),
            ),
      model.addAttempted ? SelectionError(h, m, model, "mt-2") : null,
    );
};

/** apps/web's AcpRegistryAgentRow. */
const AgentRow = (
  h: H,
  m: M,
  agent: AgentsAcpAgent,
  state: {
    readonly added: boolean;
    readonly preparing: boolean;
    readonly canAdd: boolean;
    readonly error: string | null;
  },
) => {
  const binary = agent.distribution === "binary";
  const aboutUrl = agent.website || agent.repository;
  return h.article
    .key(agent.id)
    .class("min-w-0 py-2.5")
    .children(
      h.div.class("flex min-w-0 items-center justify-between gap-3").children(
        h.div
          .class("grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3")
          .children(
            AgentIcon(h, agent),
            h.h4
              .attr("dir", "auto")
              .class("min-w-0 truncate text-sm font-medium text-foreground")
              .children(agent.name),
            agent.description
              ? h.p
                  .attr("dir", "auto")
                  .class("col-start-2 mt-0.5 truncate text-xs text-muted-foreground")
                  .children(agent.description)
              : null,
          ),
        h.div.class("flex shrink-0 items-center gap-1.5").children(
          aboutUrl
            ? Tooltip.Trigger(h, {
                key: `acp-about:${agent.id}`,
                label: m(msg`About ${{ name: agent.name }}`),
                render: (trigger) =>
                  trigger(
                    LinkButton(h, {
                      href: aboutUrl,
                      variant: "ghost-muted",
                      size: "icon-sm",
                    }),
                  )
                    .attr("aria-label", m(msg`About ${{ name: agent.name }}`))
                    .children(LucideIcon(h, ExternalLink, { size: 14 })),
              })
            : null,
          state.added
            ? h.span
                .class("px-2 text-xs text-muted-foreground")
                .children(m(msg({ context: "provider is already set up" })`Added`))
            : Button(h, {
                variant: "outline",
                size: "sm",
                disabled: !state.canAdd,
                onPress: Msg.PressedAddAcpAgent({ agent }),
              })
                .attr(
                  "aria-label",
                  state.preparing
                    ? binary
                      ? m(msg`Downloading ${{ name: agent.name }}`)
                      : m(msg`Preparing ${{ name: agent.name }}`)
                    : m(msg`Choose ${{ name: agent.name }}`),
                )
                .children(
                  state.preparing
                    ? [
                        h.span
                          .attr("aria-hidden", "true")
                          .class("inline-flex")
                          .children(Spinner(h, { size: 12 })),
                        binary ? m(msg("Downloading…")) : m(msg("Preparing…")),
                      ]
                    : m(msg({ context: "verb, picks an agent" })`Choose`),
                ),
        ),
      ),
      state.error === null
        ? null
        : h.p
            .attr("role", "alert")
            .class("mt-1 ps-9 text-xs text-destructive")
            .children(state.error),
    );
};

const SelectionError = (h: H, m: M, model: ProvidersSettingsModel, spacing: string) => {
  const error = acpSelectionError(model, m);
  return error === null
    ? null
    : h.p.attr("role", "alert").class(spacing, "text-2xs text-destructive").children(error);
};

/** apps/web's Details for an agent set up by hand: its registry ID or its local command. */
export const AcpManualStep = (
  h: H,
  m: M,
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment,
  definition: ProviderClientDefinition | undefined,
  policy: ManagedPolicySummary | null,
  requiredError: string | null,
) => {
  const local = model.addAcpMode === "local";
  return h.div.children(
    AddConfigFields(
      h,
      m,
      definition,
      model.addConfig,
      policy,
      model.addAttempted,
      environment,
      local ? ACP_COMMAND_FIELDS : ACP_ID_FIELDS,
    ),
    requiredError === null
      ? null
      : h.p
          .attr("role", "alert")
          .class("px-3 pb-3 text-xs text-destructive sm:px-4")
          .children(requiredError),
    local ? LocalArguments(h, m, model.addCommandArgs) : null,
  );
};

// apps/web's ACP_COMMAND_FORM, ACP_ID_FORM and ACP_ID_ADVANCED_FORM: the field each way of adding
// an agent needs in the form, and the rest under Advanced.
const ACP_COMMAND_FIELDS = ["commandPath"];
const ACP_ID_FIELDS = ["agentId"];
const ACP_ID_ADVANCED_FIELDS = ["commandPath", "authMethodId"];

/** What an agent set up by hand keeps under Advanced: a local command's variables, or a registry ID's command and sign-in method. */
export const AcpAdvancedFields = (
  h: H,
  m: M,
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment,
  definition: ProviderClientDefinition | undefined,
  policy: ManagedPolicySummary | null,
) =>
  model.addAcpMode === "local"
    ? [LocalVariables(h, m, model.addVariables, environment)]
    : model.addAcpMode === "manual"
      ? AddConfigFields(
          h,
          m,
          definition,
          model.addConfig,
          policy,
          model.addAttempted,
          environment,
          ACP_ID_ADVANCED_FIELDS,
        )
      : [];

/** apps/web's ProviderCommandArguments: one literal argument per row. */
const LocalArguments = (h: H, m: M, args: ReadonlyArray<string>) =>
  Settings.Row(h, {
    title: m(msg("Arguments")),
    description: m(msg("One literal argument per row, in launch order.")),
    control: Button(h, {
      variant: "outline",
      size: "sm",
      onPress: Msg.PressedAddLocalArgument(),
    }).children(LucideIcon(h, Plus, { size: 16 }), m(msg("Add argument"))),
    children:
      args.length === 0
        ? []
        : [
            h.div.class("mt-3 min-w-0 space-y-2 pb-2").children(
              args.map((argument, index) =>
                h.div
                  .key(String(index))
                  .class("flex min-w-0 items-center gap-1.5")
                  .children(
                    Input(h, {
                      value: argument,
                      onUpdate: (value) => Msg.ChangedLocalArgument({ index, value }),
                      size: "sm",
                      monospace: true,
                    })
                      .attr("aria-label", m(msg`Argument ${{ number: index + 1 }}`))
                      .attr("spellcheck", "false"),
                    Button(h, {
                      variant: "ghost-destructive",
                      size: "icon-micro",
                      onPress: Msg.PressedRemoveLocalArgument({ index }),
                    })
                      .attr("aria-label", m(msg`Remove argument ${{ number: index + 1 }}`))
                      .children(LucideIcon(h, X, { size: 12 })),
                  ),
              ),
            ),
          ],
  });

const ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER = "VARIABLE_NAME";

/** apps/web's ProviderEnvironmentSection for a new local ACP instance. */
const LocalVariables = (
  h: H,
  m: M,
  variables: ProvidersSettingsModel["addVariables"],
  environment: AgentsEnvironment,
) =>
  Settings.Row(h, {
    title: m(msg("Variables")),
    description: m(msg("API keys, base URLs, and other per-instance CLI settings.")),
    control: Button(h, {
      variant: "outline",
      size: "sm",
      onPress: Msg.PressedAddLocalVariable(),
    }).children(LucideIcon(h, Plus, { size: 12 }), m(msg("Add variable"))),
    children:
      variables.length === 0
        ? []
        : [
            h.div.class("mt-3 min-w-0 space-y-2 pb-2").children(
              variables.map((variable, index) => {
                const label = variable.name || String(index + 1);
                const valueLabel = m(msg`Environment variable value ${{ number: index + 1 }}`);
                const valuePlaceholder = m(
                  msg({ context: "placeholder for an environment variable value" })`value`,
                );
                const blocked = variableBlocksSave(variable);
                return h.div
                  .key(String(index))
                  .class("flex min-w-0 flex-col gap-1.5 rounded-lg border p-2")
                  .children(
                    h.div.class("flex min-w-0 items-center gap-1.5").children(
                      Input(h, {
                        value: variable.name,
                        onUpdate: (value) => Msg.ChangedLocalVariableName({ index, value }),
                        size: "sm",
                        monospace: true,
                        invalid: blocked,
                      })
                        .class("min-w-0 flex-1")
                        .attr("placeholder", ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER)
                        .attr("spellcheck", "false")
                        .attr(
                          "aria-label",
                          m(msg`Environment variable name ${{ number: index + 1 }}`),
                        ),
                      // apps/web's row puts the secret source beside the name.
                      variable.sensitive
                        ? SecretSourcePicker(h, {
                            key: `local-variable-source:${index}`,
                            props: {
                              sources: environment.secretSources,
                              label: valueLabel,
                              provider: sourceOf(variable),
                            },
                            onEmit: {
                              ChangedProvider: ({ provider }) =>
                                Msg.ChangedLocalVariableSource({ index, provider }),
                            },
                          })
                        : null,
                      Button(h, {
                        variant: "ghost-destructive",
                        size: "icon-micro",
                        onPress: Msg.PressedRemoveLocalVariable({ index }),
                      })
                        .attr("aria-label", m(msg`Remove environment variable ${{ name: label }}`))
                        .children(LucideIcon(h, X, { size: 12 })),
                    ),
                    h.div.class("flex min-w-0 items-start gap-1.5").children(
                      variable.sensitive
                        ? h.div.class("min-w-0 flex-1").children(
                            SecretSourceInput(h, {
                              key: `local-variable-value:${index}`,
                              props: {
                                value: variable.value,
                                sources: environment.secretSources,
                                canCheck: environment.secretSourceCheck,
                                label: valueLabel,
                                placeholder: valuePlaceholder,
                                showSource: false,
                                provider: sourceOf(variable),
                              },
                              onEmit: {
                                ChangedValue: ({ value }) =>
                                  Msg.ChangedLocalVariableValue({
                                    index,
                                    value: Redacted.make(value),
                                  }),
                                CommittedValue: ({ value }) =>
                                  Msg.ChangedLocalVariableValue({
                                    index,
                                    value: Redacted.make(value),
                                  }),
                                ChangedSecret: ({ secret }) =>
                                  Msg.ChangedLocalVariableSecret({ index, secret }),
                                ChangedValidity: () => undefined,
                              },
                            }),
                          )
                        : Input(h, {
                            value: typeof variable.value === "string" ? variable.value : "",
                            onUpdate: (value) =>
                              Msg.ChangedLocalVariableValue({ index, value: Redacted.make(value) }),
                            size: "sm",
                            monospace: true,
                          })
                            .class("min-w-0 flex-1")
                            .attr("autocomplete", "off")
                            .attr("spellcheck", "false")
                            .attr("placeholder", valuePlaceholder)
                            .attr("aria-label", valueLabel),
                      Tooltip.Trigger(h, {
                        key: `local-variable-sensitive:${index}`,
                        label: variable.sensitive
                          ? m(msg("Sensitive, stored separately"))
                          : m(msg("Plain text")),
                        render: (trigger) =>
                          Button(h, {
                            variant: "ghost-muted",
                            size: "icon-micro",
                            element: trigger(h.button),
                            onPress: Msg.ToggledLocalVariableSensitive({ index }),
                          })
                            .attr("aria-pressed", variable.sensitive ? "true" : "false")
                            .attr(
                              "aria-label",
                              m(msg`Mark environment variable ${{ name: label }} as sensitive`),
                            )
                            .children(
                              LucideIcon(h, variable.sensitive ? Lock : LockOpen, { size: 12 }),
                            ),
                      }),
                    ),
                  );
              }),
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(msg("Sensitive values are stored separately and never returned to the app.")),
                ),
            ),
          ],
  });
