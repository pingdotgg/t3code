import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ApiGatewayTestResult, ServerProvider } from "@t3tools/contracts/server";
import {
  CodexSettings,
  type ServerSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import { foldSearchText } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { type M, msg } from "gt-i18n";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import type { AtomCommand, AtomCommandResult } from "./state/runtime.ts";

const decode = Schema.decodeUnknownOption(CodexSettings);

export function isApiGateway(instance: ProviderInstanceConfig | undefined) {
  const config = instance?.config;
  return (
    instance?.driver === "codex" &&
    typeof config === "object" &&
    config !== null &&
    "setupMode" in config &&
    config.setupMode === "gateway"
  );
}

export function apiGateways(
  environmentId: EnvironmentId,
  settings: Pick<ServerSettings, "providerInstances">,
  providers: ReadonlyArray<ServerProvider>,
) {
  return Object.entries(settings.providerInstances).flatMap(([id, instance]) => {
    if (!isApiGateway(instance)) return [];
    const parsed = decode(instance.config);
    const config = parsed._tag === "Some" ? parsed.value : undefined;
    const provider = providers.find((candidate) => candidate.instanceId === id);
    return [
      {
        environmentId,
        instanceId: id as ProviderInstanceId,
        instance,
        config,
        provider,
        name: instance.displayName ?? id,
        enabled: resolveProviderInstanceEnabled(instance),
      },
    ];
  });
}

export type ApiGateway = ReturnType<typeof apiGateways>[number];

export function gatewayTestPrompt(gateway: ApiGateway, modelId: string, m: M) {
  return [
    gateway.name,
    modelId,
    m(msg("Send a short test request? Your provider may charge for it.")),
  ].join("\n");
}

export function gatewayTestResult(result: AtomCommandResult<ApiGatewayTestResult, unknown>, m: M) {
  if (result._tag === "Success") {
    if (result.value.status === "ok") return m(msg("Model responded"));
    if (result.value.status === "unavailable") return m(msg("Model unavailable"));
    if (result.value.httpStatus)
      return `${m(msg("Model test failed"))} (HTTP ${result.value.httpStatus})`;
  }
  return m(msg("Model test failed"));
}

export function gatewayStatus(gateway: ApiGateway, m: M) {
  if (!gateway.enabled) return m(msg("Off"));
  const { provider } = gateway;
  switch (provider?.gatewayStatus) {
    case "listed":
      return m(msg("Models listed"));
    case "empty":
      return m(msg("No models listed"));
    case "rejected":
      return m(msg("API key rejected"));
    case "failed":
      return m(msg("Could not list models"));
    case "missing":
      return m(msg("Enter the base URL and API key."));
    case "pending":
      return m(msg("Checking…"));
    default:
      return provider?.message ?? m(msg("Checking…"));
  }
}

export function gatewayModelGroups(gateways: ReadonlyArray<ApiGateway>, query = "") {
  const search = foldSearchText(query.trim());
  const byId = new Map<string, { id: string; name: string; gateways: ApiGateway[] }>();
  for (const gateway of gateways) {
    if (!gateway.enabled) continue;
    for (const { slug, name } of gateway.provider?.models ?? []) {
      if (search && !foldSearchText(`${slug} ${name} ${gateway.name}`).includes(search)) continue;
      const group = byId.get(slug) ?? { id: slug, name, gateways: [] };
      if (group.name === slug) group.name = name;
      group.gateways.push(gateway);
      byId.set(slug, group);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function gatewaysInScope(environments: ReadonlyArray<ProvidersEnvironment>) {
  return environments.flatMap(({ environmentId, config, providers }) =>
    config?.environment.capabilities.codexGateways
      ? apiGateways(environmentId, config.settings, providers)
      : [],
  );
}

function gatewayModelNote(gateway: ApiGateway, time: Intl.DateTimeFormat, m: M) {
  const { provider } = gateway;
  const checkedAt =
    gateway.enabled && provider?.gatewayStatus && provider.gatewayStatus !== "pending"
      ? time.format(Date.parse(provider.checkedAt))
      : null;
  return [gatewayStatus(gateway, m), checkedAt].filter(Boolean).join(" · ");
}

export function gatewayCatalogRows(
  gateways: ReadonlyArray<ApiGateway>,
  environments: ReadonlyArray<ProvidersEnvironment>,
  query: string,
  limit: number,
  locale: string,
  m: M,
) {
  const groups = gatewayModelGroups(gateways, query);
  const search = foldSearchText(query.trim());
  const time = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  const sites = new Map(
    gateways.map((gateway) => {
      const environment = environments.find((env) => env.environmentId === gateway.environmentId);
      const title = [environments.length > 1 && environment?.label, gateway.name]
        .filter(Boolean)
        .join(" · ");
      const status = gatewayModelNote(gateway, time, m);
      const { provider } = gateway;
      const canTest =
        environment?.canManage &&
        gateway.enabled &&
        provider?.gatewayStatus !== undefined &&
        provider.gatewayStatus !== "pending" &&
        (provider.status === "ready" || provider.status === "warning");
      return [gateway, { gateway, title, status, canTest }] as const;
    }),
  );
  // A site without a catalog still needs a way to fix its URL, key or manual models.
  const notices = [...sites.values()].flatMap(({ gateway, title, status }) => {
    const { provider, enabled } = gateway;
    if (enabled && provider?.status === "ready" && provider.models.length) return [];
    if (search && !foldSearchText(title).includes(search)) return [];
    const tone = !enabled ? "muted" : provider?.status === "error" ? "danger" : "warning";
    const detail =
      enabled &&
      (provider?.gatewayStatus === "failed" ||
        provider?.gatewayStatus === "empty" ||
        provider?.gatewayStatus === "listed")
        ? provider.message
        : null;
    return [
      {
        gateway,
        title,
        note: { tone, text: [status, detail].filter(Boolean).join("\n") },
      } as const,
    ];
  });
  const models = groups.slice(0, limit).map(({ id, name, gateways }) => {
    const sources = gateways.map((gateway) => sites.get(gateway)!);
    return {
      id,
      title: name === id ? id : `${name} · ${id}`,
      note: sources.map(({ title, status }) => `${title} · ${status}`).join("\n"),
      choices: sources.filter(({ canTest }) => canTest),
    };
  });
  return {
    notices,
    models,
    more: groups.length > limit,
    showSearch: gateways.length > 1 || query.length > 0 || models.length > 0,
    canRefresh: gateways.some((gateway) => gateway.enabled),
  };
}

export type GatewayCatalogModel = ReturnType<typeof gatewayCatalogRows>["models"][number];

type Target = { environmentId: EnvironmentId; input: { modelCatalogOnly: true } };

export const gatewayRefreshKey = (gateways: ReadonlyArray<ApiGateway>) =>
  JSON.stringify([
    ...new Set(
      gateways.filter((gateway) => gateway.enabled).map(({ environmentId }) => environmentId),
    ),
  ]);

export function createGatewayRefreshAtom<A, E>(refresh: AtomCommand<Target, A, E>) {
  return Atom.family((key: string) =>
    Atom.make((get) =>
      Effect.forEach(
        JSON.parse(key) as EnvironmentId[],
        (environmentId) =>
          refresh
            .run(get.registry, { environmentId, input: { modelCatalogOnly: true } })
            .pipe(Effect.result),
        { concurrency: 4 },
      ).pipe(Effect.map((results) => results.some((result) => result._tag === "Failure"))),
    ).pipe(Atom.withLabel("gateway-refresh")),
  );
}
