import type { Html } from "@effect/ui/html";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { ExternalLink, Plus } from "lucide";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  Alert,
  Button,
  LinkButton,
  LucideIcon,
  Settings,
  Switch,
  Textarea,
  buttonClass,
  inputClass,
} from "../../ui/index.ts";
import type { AgentsEnvironment } from "./AgentsModel.ts";
import {
  managedLocks,
  runtimeFields,
  type AgentsRuntimeField,
  type ProviderClientDefinition,
} from "./AgentsProviderLogic.ts";
import type { AgentsAcpAgent } from "./AgentsProvidersModel.ts";
import {
  ProvidersSettingsMessage as Msg,
  type ProvidersSettingsMessage,
  type ProvidersSettingsModel,
} from "./AgentsProvidersState.ts";
import { SettingsSelect } from "./DataSelect.ts";
import type { ManagedPolicySummary } from "@t3tools/contracts";

// apps/web's AddProviderInstanceDialog Config step, accent picker and AcpRegistrySearchStep.

type H = Html.H<ProvidersSettingsMessage>;
type Draft = ProvidersSettingsModel["addConfig"];

const FIRST_CLASS_REGISTRY_AGENT_IDS = new Set(
  providerClients.definitions.flatMap((definition) => definition.acpRegistryAgentIds ?? []),
);

export const LOCAL_ACP_DRAFT: Draft = { source: "local" };

const fieldInvalid = (field: AgentsRuntimeField, value: string | boolean | undefined) =>
  typeof value === "string" && value.trim().length > 0 && !field.secret && !field.accepts(value);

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

/** Why an ACP instance configured by hand can't be added yet, or null. */
export function acpSelectionError(model: ProvidersSettingsModel, m: MFunctionType): string | null {
  if (model.addAcpMode === null) return null;
  const value = (key: string) => {
    const raw = model.addConfig[key];
    return typeof raw === "string" ? raw.trim() : "";
  };
  if (model.addAcpMode === "local") {
    return value("commandPath").length > 0 ? null : m(msg("Executable is required."));
  }
  return value("agentId").length > 0 ? null : m(msg("Select an ACP or configure one manually."));
}

const fieldControl = (
  h: H,
  m: MFunctionType,
  field: AgentsRuntimeField,
  value: string | boolean | undefined,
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
  return h.input
    .attr("type", field.control === "password" || field.secret ? "password" : "text")
    .attr("aria-label", field.label)
    .attr("aria-invalid", fieldInvalid(field, value) ? "true" : undefined)
    .attr("placeholder", field.placeholder ?? "")
    .attr("spellcheck", "false")
    .attr("autocomplete", "off")
    .disabled(locked)
    .class(inputClass({ size: "sm", width: "w-full @min-[32rem]/settings-row:w-56" }))
    .value(typeof value === "string" ? value : "")
    .on("input", ({ value: next }) => Msg.ChangedAddConfigField({ key, value: next }));
};

/** The driver's settings form over the wizard's draft config. */
export const AddConfigFields = (
  h: H,
  m: MFunctionType,
  definition: ProviderClientDefinition | undefined,
  draft: Draft,
  policy: ManagedPolicySummary | null,
  attempted: boolean,
) => {
  const locks = definition ? managedLocks(policy, definition.driverKind) : null;
  return runtimeFields(definition, draft, m).map((field) => {
    const locked = locks?.configKeys.has(field.key) === true;
    const value = draft[field.key];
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

/** apps/web's ProviderAccentColorPicker (inline): a plus that becomes a swatch once set. */
export const AddAccentColorPicker = (h: H, m: MFunctionType, value: string) =>
  h.span.class("inline-flex shrink-0 items-center gap-0.5").children(
    h.label
      .class(buttonClass({ variant: "ghost-muted", size: "icon-xs" }), "relative overflow-hidden")
      .children(
        value
          ? h.span
              .attr("aria-hidden", "true")
              .attr("style", `background:${value}`)
              .class("size-3.5 rounded-full ring-1 ring-border")
          : LucideIcon(h, Plus, { size: 14 }),
        h.input
          .attr("type", "color")
          .attr("aria-label", m(msg("Accent color")))
          .class("absolute inset-0 cursor-pointer opacity-0")
          .value(value || "#888888")
          .on("change", ({ value: next }) => Msg.ChangedAddAccentColor({ value: next })),
      ),
    value
      ? Settings.ResetButton(h, {
          label: m(msg("Reset accent color")),
          onPress: Msg.PressedClearAddAccentColor(),
        })
      : null,
  );

const isConfiguredAgent = (environment: AgentsEnvironment, agentId: string) =>
  Object.values(environment.providerInstances).some((instance) => {
    if (instance.driver !== "acpRegistry") return false;
    const config = instance.config;
    return (
      typeof config === "object" &&
      config !== null &&
      "agentId" in config &&
      config.agentId === agentId
    );
  });

/** apps/web's AcpRegistrySearchStep. */
export const AcpRegistryStep = (
  h: H,
  m: MFunctionType,
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment,
  agents: ReadonlyArray<AgentsAcpAgent> | null,
  failed: boolean,
) => {
  const results = agents?.filter((agent) => !FIRST_CLASS_REGISTRY_AGENT_IDS.has(agent.id)) ?? null;
  const busy = model.acpPreparing !== null;
  return h.section.class("grid gap-3").children(
    h.h3.class("sr-only").children(m(msg("Choose an agent"))),
    h.div.class("flex flex-wrap items-center gap-2").children(
      h.input
        .attr("type", "search")
        .attr("role", "searchbox")
        .attr("aria-label", m(msg("Search ACP Registry")))
        .attr("placeholder", m(msg("Search agents…")))
        .attr("enterkeyhint", "search")
        .disabled(busy)
        .class(inputClass({ size: "sm", width: "min-w-40 flex-1" }))
        .value(model.acpQuery)
        .on("input", ({ value }) => Msg.ChangedAcpQuery({ value })),
      Button(h, {
        variant: "ghost-muted",
        size: "sm",
        disabled: busy,
        onPress: Msg.PressedAcpManual(),
      }).children(m(msg("Enter manually"))),
      Button(h, {
        variant: "outline",
        size: "sm",
        disabled: busy,
        onPress: Msg.PressedAcpLocal(),
      }).children(m(msg("Local ACP command"))),
    ),
    h.div
      .attr("role", "status")
      .class("sr-only")
      .children(
        results === null
          ? failed
            ? ""
            : m(msg("Searching the ACP Registry."))
          : m(
              msg(
                "{count, plural, one {{count} compatible agent found.} other {{count} compatible agents found.}}",
                { count: results.length },
              ),
            ),
      ),
    failed
      ? Alert(h, { variant: "error", size: "sm" }).children(
          m(msg("Could not search the ACP Registry.")),
        )
      : null,
    results === null
      ? failed
        ? null
        : h.div
            .class("flex min-h-20 items-center justify-center text-sm text-muted-foreground")
            .children(m(msg("Searching the registry...")))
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
        : h.div.class("max-h-64 overflow-y-auto pr-2.5").children(
            results.map((agent) => {
              const added = isConfiguredAgent(environment, agent.id);
              const preparing = model.acpPreparing === agent.id;
              return h.article
                .key(agent.id)
                .class("flex min-w-0 items-center justify-between gap-3 py-2.5")
                .children(
                  h.div
                    .class("flex min-w-0 flex-1 items-center gap-3")
                    .children(
                      agent.icon
                        ? h.img
                            .attr("src", agent.icon)
                            .attr("alt", "")
                            .class("size-6 shrink-0 rounded-md")
                        : h.span.class("size-6 shrink-0 rounded-md bg-muted"),
                      h.div
                        .class("min-w-0 flex-1")
                        .children(
                          h.h4
                            .class("min-w-0 truncate text-sm font-medium text-foreground")
                            .children(agent.name),
                          agent.description
                            ? h.p
                                .class("mt-0.5 truncate text-xs text-muted-foreground")
                                .children(agent.description)
                            : null,
                        ),
                    ),
                  h.div.class("flex shrink-0 items-center gap-1.5").children(
                    agent.website
                      ? LinkButton(h, {
                          href: agent.website,
                          variant: "ghost-muted",
                          size: "icon-xs",
                        })
                          .attr("aria-label", m(msg("About {name}", { name: agent.name })))
                          .attr("title", m(msg("About {name}", { name: agent.name })))
                          .children(LucideIcon(h, ExternalLink, { size: 14 }))
                      : null,
                    Button(h, {
                      variant: preparing ? "secondary" : "outline",
                      size: "xs",
                      disabled: busy || added,
                      onPress: Msg.PressedAddAcpAgent({
                        agentId: agent.id,
                        name: agent.name,
                        icon: agent.icon,
                      }),
                    })
                      .attr(
                        "aria-label",
                        added
                          ? m(msg("Already added {name}", { name: agent.name }))
                          : preparing
                            ? m(msg("Preparing {name}", { name: agent.name }))
                            : m(msg("Add {name}", { name: agent.name })),
                      )
                      .children(
                        added
                          ? m(msg("Added"))
                          : preparing
                            ? m(msg("Preparing"))
                            : m(msg("Add", { $context: "verb, adds an agent" })),
                      ),
                  ),
                );
            }),
          ),
  );
};

/** apps/web's manual ACP form: a registry id or a local executable, typed by hand. */
export const AcpManualStep = (
  h: H,
  m: MFunctionType,
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment,
  definition: ProviderClientDefinition | undefined,
  policy: ManagedPolicySummary | null,
) => {
  const local = model.addAcpMode === "local";
  const error = model.addAttempted ? acpSelectionError(model, m) : null;
  return h.div.class("grid gap-4").children(
    h.div.class("flex items-start justify-between gap-3").children(
      h.div.children(
        h.h3
          .class("text-sm font-medium text-foreground")
          .children(local ? m(msg("Local ACP command")) : m(msg("Enter manually"))),
        h.p.class("mt-0.5 text-xs text-muted-foreground").children(
          local
            ? m(
                msg("Run an installed ACP executable on {environment}.", {
                  environment: environment.environmentLabel,
                }),
              )
            : m(msg("Enter an official registry ID and any local executable or auth override.")),
        ),
      ),
      Button(h, {
        variant: "ghost",
        size: "xs",
        onPress: Msg.PressedAcpSearchRegistry(),
      }).children(m(msg("Search registry"))),
    ),
    h.div.children(AddConfigFields(h, m, definition, model.addConfig, policy, model.addAttempted)),
    error === null ? null : h.p.class("text-2xs text-destructive").children(error),
  );
};
