import {
  AgentPersonaPack,
  AgentProfile,
  AgentProfileId,
  type AgentProfileToolGroup,
  ProviderDriverKind,
  type ProviderGovernanceCapabilities,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";

export class PersonaPackParseError extends Schema.TaggedError<PersonaPackParseError>()(
  "PersonaPackParseError",
  {
    reason: Schema.Literals(["invalid_json", "invalid_schema"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "invalid_json"
      ? "Persona pack is not valid JSON."
      : "Persona pack failed schema validation.";
  }
}

export const BUILTIN_AGENT_PROFILES: ReadonlyArray<AgentProfile> = [
  {
    id: AgentProfileId.make("explorer"),
    name: "Explorer",
    handle: "explorer",
    instructions:
      "Read-only codebase and repository researcher. Inspect files, issues, pull requests, and memory without modifying workspace files or triggering destructive mutations.",
    providerTarget: { type: "pool", provider: ProviderDriverKind.make("claudeAgent") },
    maxRuntimeMode: "approval-required",
    sandboxProfile: "workspace-isolated",
    mcpToolGroups: ["project", "thread", "issues", "pullRequests", "memory"],
    builtIn: true,
  },
  {
    id: AgentProfileId.make("reviewer"),
    name: "Reviewer",
    handle: "reviewer",
    instructions:
      "Clean-context code reviewer. Evaluate the diff strictly against the task specification for correctness, security, and edge cases; report concrete findings with severity.",
    providerTarget: { type: "pool", provider: ProviderDriverKind.make("codex") },
    maxRuntimeMode: "approval-required",
    sandboxProfile: "workspace-isolated",
    mcpToolGroups: ["project", "thread", "pullRequests", "memory"],
    builtIn: true,
  },
];

const UNSANDBOXED_HOST_CAPABILITIES: ProviderGovernanceCapabilities = {
  nativeSandbox: "unsupported",
  networkIsolation: "unsupported",
  nativeSubagentBounds: "unsupported",
  notes: "Runs unsandboxed on host; T3 bounds apply only to app-owned MCP delegations.",
};

export const PROVIDER_GOVERNANCE_CAPABILITIES: Record<string, ProviderGovernanceCapabilities> = {
  claudeAgent: {
    nativeSandbox: "supported",
    networkIsolation: "partial",
    nativeSubagentBounds: "supported",
    notes:
      "Native sandbox and subagent bounds (CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH + _MAX_SUBAGENTS_PER_SESSION); WebFetch excluded via disallowedTools in strict profiles.",
  },
  codex: {
    nativeSandbox: "supported",
    networkIsolation: "supported",
    nativeSubagentBounds: "partial",
    notes:
      "Native workspaceWrite sandbox with networkAccess: false; subagent bounds via agents.max_concurrent_threads_per_session.",
  },
  acp: UNSANDBOXED_HOST_CAPABILITIES,
  cursor: UNSANDBOXED_HOST_CAPABILITIES,
  opencode: UNSANDBOXED_HOST_CAPABILITIES,
  pi: UNSANDBOXED_HOST_CAPABILITIES,
  grok: UNSANDBOXED_HOST_CAPABILITIES,
  kiro: UNSANDBOXED_HOST_CAPABILITIES,
  muse: UNSANDBOXED_HOST_CAPABILITIES,
  fx: UNSANDBOXED_HOST_CAPABILITIES,
  antigravity: UNSANDBOXED_HOST_CAPABILITIES,
};

export interface CleanContextReviewerInput {
  readonly taskSpec: string;
  readonly gitDiff: string;
  readonly builderProvider: string;
  readonly reviewRound: number;
}

export interface CleanContextReviewerResult {
  readonly prompt: string;
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface PersonaPackExportResult {
  readonly pack: AgentPersonaPack;
  readonly json: string;
  readonly redactedCount: number;
}

export interface PersonaPackParseResult {
  readonly pack: AgentPersonaPack;
  readonly redactedCount: number;
}

const SECRET_TOKEN_PATTERNS: ReadonlyArray<RegExp> = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

function stripSecretTokens(text: string): { readonly text: string; readonly count: number } {
  let redacted = text;
  let count = 0;
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    redacted = redacted.replace(pattern, () => {
      count += 1;
      return "[REDACTED]";
    });
  }
  return { text: redacted, count };
}

function sanitizeProfiles(profiles: ReadonlyArray<AgentProfile>): {
  readonly profiles: ReadonlyArray<AgentProfile>;
  readonly redactedCount: number;
} {
  let redactedCount = 0;
  const sanitized = profiles.map((profile) => {
    const result = stripSecretTokens(profile.instructions);
    redactedCount += result.count;
    return result.count === 0 ? profile : { ...profile, instructions: result.text };
  });
  return { profiles: sanitized, redactedCount };
}

function providerFamily(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (
    normalized === "claudeagent" ||
    normalized.includes("claude") ||
    normalized.includes("anthropic")
  ) {
    return "anthropic";
  }
  if (normalized === "codex" || normalized.includes("openai")) {
    return "openai";
  }
  if (
    normalized === "antigravity" ||
    normalized.includes("gemini") ||
    normalized.includes("google")
  ) {
    return "google";
  }
  if (normalized === "grok" || normalized.includes("xai")) {
    return "xai";
  }
  return normalized;
}

const PREFERRED_CROSS_FAMILY_PARTNER: Readonly<Record<string, string>> = {
  anthropic: "openai",
  openai: "anthropic",
};

const isToolGroupAllowed = (profile: AgentProfile, group: AgentProfileToolGroup): boolean =>
  profile.mcpToolGroups === undefined ? true : profile.mcpToolGroups.includes(group);

const buildProfileSystemPrompt = (profile: AgentProfile): string => {
  const identityHeader = `You are @${profile.handle} (${profile.name}), profile ID "${profile.id}". Stay in this role and honor its scope and tool boundaries.`;
  const instructions = profile.instructions.trim();
  return instructions.length === 0 ? identityHeader : `${identityHeader}\n\n${instructions}`;
};

const pickCrossFamilyReviewerProvider = (
  builderProvider: string,
  availableProviders: readonly string[],
): string | null => {
  const builderFamily = providerFamily(builderProvider);
  const candidates = availableProviders.filter(
    (candidate) => candidate.trim().length > 0 && providerFamily(candidate) !== builderFamily,
  );
  if (candidates.length === 0) return null;

  const preferredFamily = PREFERRED_CROSS_FAMILY_PARTNER[builderFamily];
  if (preferredFamily !== undefined) {
    const preferred = candidates.find((candidate) => providerFamily(candidate) === preferredFamily);
    if (preferred !== undefined) return preferred;
  }
  return candidates[0] ?? null;
};

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodePersonaPack = Schema.decodeUnknownEffect(AgentPersonaPack);

const exportPersonaPack = (
  profiles: ReadonlyArray<AgentProfile>,
  exportedAt = DateTime.formatIso(DateTime.nowUnsafe()),
): PersonaPackExportResult => {
  const { profiles: sanitizedProfiles, redactedCount } = sanitizeProfiles(profiles);
  const pack: AgentPersonaPack = {
    format: "mncode.persona-pack",
    version: 1,
    exportedAt,
    profiles: sanitizedProfiles,
  };
  return {
    pack,
    json: JSON.stringify(pack, null, 2),
    redactedCount,
  };
};

export class AgentProfileService extends Context.Service<
  AgentProfileService,
  {
    readonly listProfiles: () => Effect.Effect<ReadonlyArray<AgentProfile>, ServerSettingsError>;
    readonly resolveProfile: (
      ref: string,
    ) => Effect.Effect<AgentProfile | null, ServerSettingsError>;
    readonly isToolGroupAllowed: (profile: AgentProfile, group: AgentProfileToolGroup) => boolean;
    readonly buildProfileSystemPrompt: (profile: AgentProfile) => string;
    readonly buildCleanContextReviewerPrompt: (
      input: CleanContextReviewerInput,
    ) => Effect.Effect<CleanContextReviewerResult>;
    readonly pickCrossFamilyReviewerProvider: (
      builderProvider: string,
      availableProviders: readonly string[],
    ) => string | null;
    readonly exportPersonaPack: (
      profiles: ReadonlyArray<AgentProfile>,
      exportedAt?: string,
    ) => PersonaPackExportResult;
    readonly parsePersonaPack: (
      rawJson: string,
    ) => Effect.Effect<PersonaPackParseResult, PersonaPackParseError>;
  }
>()("t3/agentProfiles/AgentProfileService") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const listProfiles = Effect.fn("AgentProfileService.listProfiles")(function* () {
    const settings = yield* serverSettings.getSettings;
    const merged = new Map<AgentProfileId, AgentProfile>();
    for (const builtIn of BUILTIN_AGENT_PROFILES) {
      merged.set(builtIn.id, builtIn);
    }
    for (const configured of Object.values(settings.agentProfiles)) {
      merged.set(configured.id, configured);
    }
    return Array.from(merged.values());
  });

  const resolveProfile = Effect.fn("AgentProfileService.resolveProfile")(function* (ref: string) {
    const trimmed = ref.trim();
    if (trimmed.length === 0) return null;

    const profiles = yield* listProfiles();
    const byId = profiles.find((profile) => profile.id === trimmed);
    if (byId !== undefined) return byId;

    const normalizedHandle = (trimmed.startsWith("@") ? trimmed.slice(1) : trimmed).toLowerCase();
    const byHandle = profiles.find((profile) => profile.handle.toLowerCase() === normalizedHandle);
    if (byHandle !== undefined) return byHandle;

    // Preserve mentions after handle renames via previousHandles.
    const byPreviousHandle = profiles.find((profile) =>
      profile.previousHandles?.some((prev) => prev.toLowerCase() === normalizedHandle),
    );
    return byPreviousHandle ?? null;
  });

  const buildCleanContextReviewerPrompt = Effect.fn(
    "AgentProfileService.buildCleanContextReviewerPrompt",
  )(function* (input: CleanContextReviewerInput) {
    yield* Effect.annotateCurrentSpan({
      reviewRound: input.reviewRound,
      builderProvider: input.builderProvider,
    });
    if (input.reviewRound >= 1) {
      return {
        prompt: "",
        allowed: false,
        reason: "max_review_rounds_exceeded",
      } satisfies CleanContextReviewerResult;
    }

    const prompt = [
      "You are an independent code reviewer evaluating a proposed change with fresh context.",
      "Review strictly against the task specification and git diff below. Report concrete defects, security issues, and missing edge cases by severity.",
      "",
      "<task_spec>",
      input.taskSpec.trim(),
      "</task_spec>",
      "",
      "<git_diff>",
      input.gitDiff,
      "</git_diff>",
    ].join("\n");

    return {
      prompt,
      allowed: true,
    } satisfies CleanContextReviewerResult;
  });

  const parsePersonaPack = Effect.fn("AgentProfileService.parsePersonaPack")(function* (
    rawJson: string,
  ) {
    const parsedJson = yield* decodeUnknownJson(rawJson).pipe(
      Effect.mapError((cause) => new PersonaPackParseError({ reason: "invalid_json", cause })),
    );

    const decoded = yield* decodePersonaPack(parsedJson).pipe(
      Effect.mapError((cause) => new PersonaPackParseError({ reason: "invalid_schema", cause })),
    );

    const { profiles, redactedCount } = sanitizeProfiles(decoded.profiles);
    return {
      pack: { ...decoded, profiles },
      redactedCount,
    } satisfies PersonaPackParseResult;
  });

  return AgentProfileService.of({
    listProfiles,
    resolveProfile,
    isToolGroupAllowed,
    buildProfileSystemPrompt,
    buildCleanContextReviewerPrompt,
    pickCrossFamilyReviewerProvider,
    exportPersonaPack,
    parsePersonaPack,
  });
});

export const layer = Layer.effect(AgentProfileService, make);
