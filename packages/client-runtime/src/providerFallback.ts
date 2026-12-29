import type { AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  type ProviderFallbackPolicy,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  effectiveProviderFallbackPolicy,
  sameModelTarget,
  selectionIdentityKey,
  type FallbackCandidateEvaluation,
  type FallbackPlanEvaluation,
} from "@t3tools/shared/providerFallback";
import * as Atom from "effect/reactivity/Atom";

export {
  effectiveProviderFallbackPolicy,
  sameModelTarget,
  type FallbackCandidateEvaluation,
  type FallbackPlanEvaluation,
};

export function clampFallbackPercent(value: number, fallback = 5): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function addFallbackSelection(
  policy: ProviderFallbackPolicy,
  selection: ModelSelection,
): ProviderFallbackPolicy {
  const key = selectionIdentityKey(selection);
  const existingIndex = policy.order.findIndex((entry) => selectionIdentityKey(entry) === key);
  if (existingIndex >= 0) {
    const next = [...policy.order];
    next[existingIndex] = selection;
    return { ...policy, order: next };
  }
  if (policy.order.length >= 32) return policy;
  return { ...policy, order: [...policy.order, selection] };
}

export function removeFallbackSelection(
  policy: ProviderFallbackPolicy,
  index: number,
): ProviderFallbackPolicy {
  if (index < 0 || index >= policy.order.length) return policy;
  return {
    ...policy,
    order: policy.order.filter((_, current) => current !== index),
  };
}

export function moveFallbackSelection(
  policy: ProviderFallbackPolicy,
  fromIndex: number,
  toIndex: number,
): ProviderFallbackPolicy {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= policy.order.length ||
    toIndex >= policy.order.length ||
    fromIndex === toIndex
  ) {
    return policy;
  }
  const next = [...policy.order];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return policy;
  next.splice(toIndex, 0, moved);
  return { ...policy, order: next };
}

export function updateProviderFallbackPolicy(
  _settings: {
    readonly providerFallback: ProviderFallbackPolicy;
    readonly providerFallbackByDevice: Readonly<Record<string, ProviderFallbackPolicy>>;
  },
  deviceKey: string | null,
  policy: ProviderFallbackPolicy | null,
): ServerSettingsPatch {
  const trimmedKey = deviceKey?.trim() ?? "";
  if (trimmedKey.length === 0) {
    return {
      providerFallback: policy ?? DEFAULT_PROVIDER_FALLBACK_POLICY,
    };
  }
  return {
    providerFallbackByDevice: {
      [trimmedKey]: policy,
    },
  };
}

type SessionStateLookup = (environmentId: EnvironmentId) => Atom.Atom<AuthSessionState | null>;
const sessionStateLookupAtom = Atom.make<SessionStateLookup | null>(null).pipe(Atom.keepAlive);
let activeSessionStateLookup: SessionStateLookup | null = null;

/** Registered by `createEnvironmentSessionAtoms` so apps share one reactive device-key lookup. */
export function registerProviderFallbackSessionStateAtom(lookup: SessionStateLookup): void {
  activeSessionStateLookup = lookup;
}

export const providerFallbackDeviceKeyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null => {
    const lookup = get(sessionStateLookupAtom) ?? activeSessionStateLookup;
    if (lookup === null) return null;
    const session = get(lookup(environmentId));
    if (!session || !session.authenticated) return null;
    return session.proofKeyThumbprint ?? session.sessionId ?? null;
  }).pipe(Atom.withLabel(`provider-fallback-device-key:${environmentId}`)),
);
