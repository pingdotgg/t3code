import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export const PROJECT_MODEL_POLICY_STORAGE_KEY = "t3code:fork:project-model-policy:v1";

export const ProjectModelPolicy = Schema.Struct({
  /** Case-insensitive substrings or exact slugs allowed for this project. Empty falls back to global defaults. */
  allowedModels: Schema.Array(TrimmedNonEmptyString),
  /** Case-insensitive substrings or exact slugs explicitly discouraged for this project. */
  blockedModels: Schema.Array(TrimmedNonEmptyString),
  maxTokensPerRun: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  notes: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProjectModelPolicy = typeof ProjectModelPolicy.Type;

export const ProjectModelPolicyState = Schema.Struct({
  defaultAllowedModels: Schema.Array(TrimmedNonEmptyString),
  flaggedExpensiveModels: Schema.Array(TrimmedNonEmptyString),
  minCacheHitPercent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  highTokensPerRunThreshold: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Keyed by `${environmentId}:${projectId}` or bare `projectId`. */
  byProjectKey: Schema.Record(Schema.String, ProjectModelPolicy),
});
export type ProjectModelPolicyState = typeof ProjectModelPolicyState.Type;

export const DEFAULT_PROJECT_MODEL_POLICY_STATE: ProjectModelPolicyState = {
  defaultAllowedModels: [],
  flaggedExpensiveModels: ["claude-opus", "opus-5", "o1", "o3-pro"],
  minCacheHitPercent: 20,
  highTokensPerRunThreshold: 150_000,
  byProjectKey: {},
};

export interface GlobalModelPolicyPatch {
  readonly defaultAllowedModels?: ReadonlyArray<string> | undefined;
  readonly flaggedExpensiveModels?: ReadonlyArray<string> | undefined;
  readonly minCacheHitPercent?: number | undefined;
  readonly highTokensPerRunThreshold?: number | undefined;
}

export function projectPolicyKey(environmentId: string | null, projectId: string): string {
  return environmentId ? `${environmentId}:${projectId}` : projectId;
}

export function resolveProjectPolicy(
  state: ProjectModelPolicyState,
  environmentId: string | null,
  projectId: string,
): ProjectModelPolicy | null {
  if (environmentId) {
    const scoped = state.byProjectKey[projectPolicyKey(environmentId, projectId)];
    if (scoped) return scoped;
  }
  return state.byProjectKey[projectId] ?? null;
}

function cleanModelPatterns(patterns: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function cleanPolicy(policy: ProjectModelPolicy): ProjectModelPolicy {
  const cleaned: {
    allowedModels: string[];
    blockedModels: string[];
    maxTokensPerRun?: number;
    notes?: string;
  } = {
    allowedModels: cleanModelPatterns(policy.allowedModels),
    blockedModels: cleanModelPatterns(policy.blockedModels),
  };
  if (typeof policy.maxTokensPerRun === "number" && policy.maxTokensPerRun > 0) {
    cleaned.maxTokensPerRun = Math.max(1, Math.round(policy.maxTokensPerRun));
  }
  const notes = policy.notes?.trim();
  if (notes) cleaned.notes = notes;
  return cleaned;
}

export function upsertProjectModelPolicy(
  state: ProjectModelPolicyState,
  key: string,
  policy: ProjectModelPolicy | null,
): ProjectModelPolicyState {
  const next = { ...state.byProjectKey };
  if (policy === null) {
    delete next[key];
  } else {
    next[key] = cleanPolicy(policy);
  }
  return { ...state, byProjectKey: next };
}

export function updateGlobalModelPolicy(
  state: ProjectModelPolicyState,
  patch: GlobalModelPolicyPatch,
): ProjectModelPolicyState {
  return {
    ...state,
    defaultAllowedModels:
      patch.defaultAllowedModels !== undefined
        ? cleanModelPatterns(patch.defaultAllowedModels)
        : state.defaultAllowedModels,
    flaggedExpensiveModels:
      patch.flaggedExpensiveModels !== undefined
        ? cleanModelPatterns(patch.flaggedExpensiveModels)
        : state.flaggedExpensiveModels,
    minCacheHitPercent:
      patch.minCacheHitPercent !== undefined
        ? Math.max(0, Math.min(100, Math.round(patch.minCacheHitPercent)))
        : state.minCacheHitPercent,
    highTokensPerRunThreshold:
      patch.highTokensPerRunThreshold !== undefined && patch.highTokensPerRunThreshold > 0
        ? Math.round(patch.highTokensPerRunThreshold)
        : state.highTokensPerRunThreshold,
  };
}

export function matchModelPattern(model: string, pattern: string): boolean {
  const needle = pattern.trim().toLowerCase();
  if (!needle) return false;
  const haystack = model.trim().toLowerCase();
  if (!haystack) return false;
  return haystack === needle || haystack.includes(needle);
}

function matchesAnyPattern(model: string, patterns: ReadonlyArray<string>): boolean {
  return patterns.some((pattern) => matchModelPattern(model, pattern));
}

export interface ModelComplianceInput {
  readonly model: string;
  readonly provider: string;
  readonly projectPolicy: ProjectModelPolicy | null;
  readonly state: ProjectModelPolicyState;
}

export interface ModelCompliance {
  readonly status: "ok" | "wrong_model" | "expensive_flag";
  readonly reason: string | null;
}

export function classifyModelCompliance(input: ModelComplianceInput): ModelCompliance {
  const { model, projectPolicy, state } = input;
  if (projectPolicy && matchesAnyPattern(model, projectPolicy.blockedModels)) {
    return { status: "wrong_model", reason: "Blocked for project" };
  }
  if (projectPolicy && projectPolicy.allowedModels.length > 0) {
    if (!matchesAnyPattern(model, projectPolicy.allowedModels)) {
      return { status: "wrong_model", reason: "Outside project expected models" };
    }
    return { status: "ok", reason: null };
  }
  if (
    state.defaultAllowedModels.length > 0 &&
    !matchesAnyPattern(model, state.defaultAllowedModels)
  ) {
    return { status: "wrong_model", reason: "Outside default expected models" };
  }
  if (matchesAnyPattern(model, state.flaggedExpensiveModels)) {
    return { status: "expensive_flag", reason: "High-cost model (verify intent)" };
  }
  return { status: "ok", reason: null };
}

export function useProjectModelPolicyStore() {
  const [state, setState] = useLocalStorage(
    PROJECT_MODEL_POLICY_STORAGE_KEY,
    DEFAULT_PROJECT_MODEL_POLICY_STATE,
    ProjectModelPolicyState,
  );
  return {
    state,
    setState,
    setProjectPolicy: (key: string, policy: ProjectModelPolicy | null) =>
      setState((prev) => upsertProjectModelPolicy(prev, key, policy)),
    updateGlobal: (patch: GlobalModelPolicyPatch) =>
      setState((prev) => updateGlobalModelPolicy(prev, patch)),
    resetDefaults: () => setState(DEFAULT_PROJECT_MODEL_POLICY_STATE),
  };
}
