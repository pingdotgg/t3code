import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import { defaultInstanceIdForDriver } from "@t3tools/contracts/providerInstance";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import { type ServerProvider } from "@t3tools/contracts/server";

/**
 * apps/web's resolveProjectDefaultProviderModelSelection (providerInstances.ts, not shared): the
 * first driver's healthy instance, its default instance first, then that instance's default model.
 */
export function projectDefaultProviderSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  projectId: ProjectId,
  preferredDriver?: ServerProvider["driver"],
): ModelSelection | null {
  const entries = providers.map((provider) => ({
    provider,
    enabled: resolveReportedProviderEnabled(settings, projectId, provider),
    isDefault: provider.instanceId === defaultInstanceIdForDriver(provider.driver),
  }));
  const drivers = [...new Set(entries.map((entry) => entry.provider.driver))];
  const sorted = drivers.flatMap((driver) => {
    const bucket = entries.filter((entry) => entry.provider.driver === driver);
    return [...bucket.filter((entry) => entry.isDefault), ...bucket.filter((e) => !e.isDefault)];
  });
  const selectable = (entry: (typeof sorted)[number]) =>
    entry.enabled && entry.provider.availability !== "unavailable";
  const healthy = (entry: (typeof sorted)[number]) =>
    selectable(entry) &&
    (entry.provider.status === "ready" ||
      (entry.provider.status === "warning" &&
        (entry.provider.subProviders ?? []).some((sub) => sub.unavailableReason === undefined) &&
        entry.provider.models.some((model) =>
          (entry.provider.subProviders ?? []).some(
            (sub) => sub.unavailableReason === undefined && sub.name === model.subProvider,
          ),
        )));
  const pick = (list: ReadonlyArray<(typeof sorted)[number]>) =>
    list.find(healthy) ??
    list.find((entry) => selectable(entry) && entry.provider.status !== "error");
  const firstDriver = preferredDriver ?? sorted[0]?.provider.driver;
  const entry =
    pick(sorted.filter((candidate) => candidate.provider.driver === firstDriver)) ?? pick(sorted);
  if (entry === undefined) return null;
  const models = entry.provider.models;
  const model =
    models.find((m) => m.isDefault && !m.isCustom)?.slug ??
    models.find((m) => !m.isCustom)?.slug ??
    models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[entry.provider.driver];
  return model === undefined ? null : { instanceId: entry.provider.instanceId, model };
}
