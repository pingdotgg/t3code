import type {
  BraintrustTracingAgent,
  ManagedPolicyBraintrust,
  ProviderDriverKind,
} from "@t3tools/contracts";

export const DEFAULT_BRAINTRUST_API_URL = "https://api-eu.braintrust.dev";
export const PLACEHOLDER_BRAINTRUST_SYSTEM_PROMPT_SLUG = "t3-plana-system";
export const DEFAULT_BRAINTRUST_PROMPT_CACHE_TTL_MS = 60_000;
export const DEFAULT_BRAINTRUST_TRACING_AGENTS: ReadonlyArray<BraintrustTracingAgent> = [
  "claude",
  "codex",
];

const ENVIRONMENT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type BraintrustPromptScope = "portfolio" | "property";

export interface BraintrustPromptSlugs {
  readonly defaultSlug: string;
  readonly portfolioSlug: string | undefined;
  readonly propertySlug: string | undefined;
  readonly usingPlaceholderDefault: boolean;
}

export interface BraintrustTracingConfig {
  readonly enabled: boolean;
  readonly project: string | undefined;
  readonly apiUrl: string;
  readonly agents: ReadonlyArray<BraintrustTracingAgent>;
}

export interface ResolvedBraintrustConfig {
  readonly apiKey: string | undefined;
  readonly apiUrl: string;
  readonly project: string | undefined;
  readonly environment: string | undefined;
  readonly cacheTtlMs: number;
  readonly prompts: BraintrustPromptSlugs;
  readonly tracing: BraintrustTracingConfig;
}

function readTrimmedEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }
  return undefined;
}

function parseTracingAgents(
  raw: string | undefined,
): ReadonlyArray<BraintrustTracingAgent> | undefined {
  if (raw === undefined) return undefined;
  const agents: Array<BraintrustTracingAgent> = [];
  for (const token of raw.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (normalized === "claude" || normalized === "codex") {
      if (!agents.includes(normalized)) agents.push(normalized);
    }
  }
  return agents.length > 0 ? agents : undefined;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeApiUrl(value: string | undefined): string {
  const candidate = value ?? DEFAULT_BRAINTRUST_API_URL;
  return candidate.replace(/\/+$/, "");
}

function normalizeEnvironmentSlug(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return ENVIRONMENT_SLUG_PATTERN.test(value) ? value : undefined;
}

/**
 * Resolve Braintrust settings from the server environment and optional `ManagedPolicy.braintrust`.
 * Environment variables take precedence; `BRAINTRUST_API_KEY` is only ever read from env.
 */
export function resolveBraintrustConfig(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly policy?: ManagedPolicyBraintrust | undefined;
}): ResolvedBraintrustConfig {
  const { env, policy } = input;
  const apiKey = readTrimmedEnv(env, "BRAINTRUST_API_KEY");
  const apiUrl = normalizeApiUrl(readTrimmedEnv(env, "BRAINTRUST_API_URL") ?? policy?.apiUrl);
  const project = readTrimmedEnv(env, "BRAINTRUST_PROJECT") ?? policy?.project;
  const environment = normalizeEnvironmentSlug(
    readTrimmedEnv(env, "BRAINTRUST_ENVIRONMENT") ?? policy?.environment,
  );
  const cacheTtlMs = parsePositiveInt(
    readTrimmedEnv(env, "T3CODE_BRAINTRUST_PROMPT_CACHE_TTL_MS"),
    DEFAULT_BRAINTRUST_PROMPT_CACHE_TTL_MS,
  );

  const configuredDefaultSlug =
    readTrimmedEnv(env, "T3CODE_BRAINTRUST_SYSTEM_PROMPT_SLUG") ?? policy?.prompts?.defaultSlug;
  const portfolioSlug =
    readTrimmedEnv(env, "T3CODE_BRAINTRUST_PORTFOLIO_PROMPT_SLUG") ??
    policy?.prompts?.portfolioSlug;
  const propertySlug =
    readTrimmedEnv(env, "T3CODE_BRAINTRUST_PROPERTY_PROMPT_SLUG") ?? policy?.prompts?.propertySlug;

  const traceProject =
    readTrimmedEnv(env, "T3CODE_BRAINTRUST_TRACE_PROJECT") ?? policy?.tracing?.project ?? project;
  const traceAgents =
    parseTracingAgents(readTrimmedEnv(env, "T3CODE_BRAINTRUST_TRACE_AGENTS")) ??
    policy?.tracing?.agents ??
    DEFAULT_BRAINTRUST_TRACING_AGENTS;
  const explicitTracingToggle =
    parseBooleanEnv(readTrimmedEnv(env, "T3CODE_BRAINTRUST_TRACING")) ?? policy?.tracing?.enabled;
  const tracingEnabled =
    explicitTracingToggle ?? (apiKey !== undefined && traceProject !== undefined);

  return {
    apiKey,
    apiUrl,
    project,
    environment,
    cacheTtlMs,
    prompts: {
      defaultSlug: configuredDefaultSlug ?? PLACEHOLDER_BRAINTRUST_SYSTEM_PROMPT_SLUG,
      portfolioSlug,
      propertySlug,
      usingPlaceholderDefault:
        configuredDefaultSlug === undefined &&
        portfolioSlug === undefined &&
        propertySlug === undefined,
    },
    tracing: {
      enabled: tracingEnabled,
      project: traceProject,
      apiUrl,
      agents: traceAgents,
    },
  };
}

export function selectPromptSlugForScope(
  prompts: BraintrustPromptSlugs,
  scope: BraintrustPromptScope,
): string {
  if (scope === "portfolio") return prompts.portfolioSlug ?? prompts.defaultSlug;
  return prompts.propertySlug ?? prompts.defaultSlug;
}

export function tracingAgentForDriver(
  driver: ProviderDriverKind,
): BraintrustTracingAgent | undefined {
  if (driver === "claudeAgent") return "claude";
  if (driver === "codex") return "codex";
  return undefined;
}

const BRAINTRUST_TRACING_ENV_KEYS = new Set(["BRAINTRUST_API_KEY", "BRAINTRUST_API_URL"]);

export function buildBraintrustTracingEnvironment(
  config: ResolvedBraintrustConfig,
  driver: ProviderDriverKind,
): Record<string, string> {
  if (!config.tracing.enabled) return {};
  const agent = tracingAgentForDriver(driver);
  if (agent === undefined || !config.tracing.agents.includes(agent)) return {};
  // The `bt trace hook` routes by braintrust.json; it only needs credentials and the API host.
  return {
    BRAINTRUST_API_URL: config.tracing.apiUrl,
    ...(config.apiKey === undefined ? {} : { BRAINTRUST_API_KEY: config.apiKey }),
  };
}

/**
 * Apply Braintrust tracing credentials to a spawned agent's base environment.
 * Strips inherited Braintrust credentials when tracing is disabled or excluded for the driver.
 */
export function applyBraintrustTracingEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  config: ResolvedBraintrustConfig,
  driver: ProviderDriverKind,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (BRAINTRUST_TRACING_ENV_KEYS.has(key.toUpperCase())) continue;
    next[key] = value;
  }
  return {
    ...next,
    ...buildBraintrustTracingEnvironment(config, driver),
  };
}
