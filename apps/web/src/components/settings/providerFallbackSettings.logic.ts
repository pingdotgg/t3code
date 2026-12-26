import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderFallbackPolicy, ServerSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ModelEsque } from "../chat/providerIconUtils";

export const MAX_PROVIDER_FALLBACK_ORDER = 32;
export const MIN_FALLBACK_PERCENT = 0;
export const MAX_FALLBACK_PERCENT = 100;

export type FallbackEditScope = "shared" | "device";

export function clampFallbackPercent(value: number): number {
  if (!Number.isFinite(value)) return MIN_FALLBACK_PERCENT;
  return Math.min(MAX_FALLBACK_PERCENT, Math.max(MIN_FALLBACK_PERCENT, Math.round(value)));
}

export function fallbackModelKey(selection: Pick<ModelSelection, "instanceId" | "model">): string {
  return JSON.stringify([selection.instanceId, selection.model]);
}

export function hasFallbackDeviceOverride(
  settings: Pick<ServerSettings, "providerFallbackByDevice">,
  deviceKey: string | null,
): boolean {
  return deviceKey !== null && Object.hasOwn(settings.providerFallbackByDevice, deviceKey);
}

export function resolveEffectiveFallbackPolicy(
  settings: Pick<ServerSettings, "providerFallback" | "providerFallbackByDevice">,
  deviceKey: string | null,
): { readonly policy: ProviderFallbackPolicy; readonly overridden: boolean } {
  if (deviceKey !== null && Object.hasOwn(settings.providerFallbackByDevice, deviceKey)) {
    const override = settings.providerFallbackByDevice[deviceKey];
    if (override !== undefined) return { policy: override, overridden: true };
  }
  return { policy: settings.providerFallback, overridden: false };
}

export function resolveScopedFallbackPolicy(
  settings: Pick<ServerSettings, "providerFallback" | "providerFallbackByDevice">,
  deviceKey: string | null,
  scope: FallbackEditScope,
): {
  readonly policy: ProviderFallbackPolicy;
  readonly hasOverride: boolean;
  readonly editingDevice: boolean;
} {
  const hasOverride = hasFallbackDeviceOverride(settings, deviceKey);
  const editingDevice = scope === "device" && deviceKey !== null;
  if (editingDevice && hasOverride && deviceKey !== null) {
    const override = settings.providerFallbackByDevice[deviceKey];
    if (override !== undefined) {
      return { policy: override, hasOverride: true, editingDevice: true };
    }
  }
  return { policy: settings.providerFallback, hasOverride, editingDevice };
}

export function isDuplicateFallbackModel(
  order: ReadonlyArray<ModelSelection>,
  candidate: Pick<ModelSelection, "instanceId" | "model">,
  ignoreIndex: number | null,
): boolean {
  const key = fallbackModelKey(candidate);
  return order.some((entry, index) => index !== ignoreIndex && fallbackModelKey(entry) === key);
}

export function appendFallbackOrderItem(
  order: ReadonlyArray<ModelSelection>,
  next: ModelSelection,
): ReadonlyArray<ModelSelection> {
  if (order.length >= MAX_PROVIDER_FALLBACK_ORDER) return order;
  if (isDuplicateFallbackModel(order, next, null)) return order;
  return [...order, next];
}

export function replaceFallbackOrderItem(
  order: ReadonlyArray<ModelSelection>,
  index: number,
  next: ModelSelection,
): ReadonlyArray<ModelSelection> {
  if (index < 0 || index >= order.length) return order;
  if (isDuplicateFallbackModel(order, next, index)) return order;
  return order.map((entry, candidate) => (candidate === index ? next : entry));
}

export function removeFallbackOrderItem(
  order: ReadonlyArray<ModelSelection>,
  index: number,
): ReadonlyArray<ModelSelection> {
  if (index < 0 || index >= order.length) return order;
  return order.filter((_, candidate) => candidate !== index);
}

export function moveFallbackOrderItem(
  order: ReadonlyArray<ModelSelection>,
  index: number,
  delta: -1 | 1,
): ReadonlyArray<ModelSelection> {
  const target = index + delta;
  if (index < 0 || index >= order.length || target < 0 || target >= order.length) return order;
  const next = [...order];
  const moved = next[index];
  const displaced = next[target];
  if (moved === undefined || displaced === undefined) return order;
  next[index] = displaced;
  next[target] = moved;
  return next;
}

export function pickSeedFallbackSelection(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>,
  existingOrder: ReadonlyArray<ModelSelection>,
): ModelSelection | null {
  const used = new Set(existingOrder.map(fallbackModelKey));
  const prioritized = [
    ...entries.filter((entry) => entry.enabled && entry.isAvailable),
    ...entries.filter((entry) => !(entry.enabled && entry.isAvailable)),
  ];
  for (const entry of prioritized) {
    const models = modelOptionsByInstance.get(entry.instanceId) ?? [];
    const available = models.find(
      (model) =>
        !model.isUnavailable &&
        !used.has(fallbackModelKey({ instanceId: entry.instanceId, model: model.slug })),
    );
    if (available) return createModelSelection(entry.instanceId, available.slug);
  }
  const fallbackEntry = prioritized[0];
  if (!fallbackEntry) return null;
  const firstModel = modelOptionsByInstance.get(fallbackEntry.instanceId)?.[0];
  return firstModel ? createModelSelection(fallbackEntry.instanceId, firstModel.slug) : null;
}

export function summarizeFallbackPolicy(
  policy: ProviderFallbackPolicy,
  overridden: boolean,
  resolve: MessageResolver = mSource,
): string {
  if (!policy.enabled) {
    return overridden
      ? resolve(msg("Off on this device"))
      : resolve(msg({ context: "provider fallback is turned off" })`Off`);
  }
  const count = policy.order.length;
  if (count === 0) {
    return overridden
      ? resolve(msg("On on this device · no models"))
      : resolve(msg("On · no models"));
  }
  if (overridden) {
    return resolve(
      msg`${plural(
        { count },
        {
          one: part`On on this device · ${{ count }} model`,
          other: part`On on this device · ${{ count }} models`,
        },
      )}`,
    );
  }
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`On · ${{ count }} model`,
        other: part`On · ${{ count }} models`,
      },
    )}`,
  );
}
