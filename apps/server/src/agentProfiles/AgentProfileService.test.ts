import { describe, expect, it } from "@effect/vitest";
import { AgentProfileId, ProviderDriverKind, type AgentProfile } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as AgentProfileService from "./AgentProfileService.ts";

const makeLayer = (agentProfiles: Record<AgentProfileId, AgentProfile> = {}) =>
  AgentProfileService.layer.pipe(
    Layer.provide(ServerSettings.ServerSettingsService.layerTest({ agentProfiles })),
  );

describe("AgentProfileService", () => {
  it("exports builtin explorer and reviewer profiles with expected guardrails", () => {
    const byId = new Map(
      AgentProfileService.BUILTIN_AGENT_PROFILES.map((profile) => [profile.id, profile]),
    );

    const explorer = byId.get(AgentProfileId.make("explorer"));
    expect(explorer).toBeDefined();
    expect(explorer?.handle).toBe("explorer");
    expect(explorer?.maxRuntimeMode).toBe("approval-required");
    expect(explorer?.sandboxProfile).toBe("workspace-isolated");
    expect(explorer?.mcpToolGroups).toEqual([
      "project",
      "thread",
      "issues",
      "pullRequests",
      "memory",
    ]);
    expect(explorer?.builtIn).toBe(true);

    const reviewer = byId.get(AgentProfileId.make("reviewer"));
    expect(reviewer).toBeDefined();
    expect(reviewer?.handle).toBe("reviewer");
    expect(reviewer?.maxRuntimeMode).toBe("approval-required");
    expect(reviewer?.sandboxProfile).toBe("workspace-isolated");
    expect(reviewer?.mcpToolGroups).toEqual(["project", "thread", "pullRequests", "memory"]);
    expect(reviewer?.builtIn).toBe(true);
  });

  it("exports provider governance capability declarations for all supported drivers", () => {
    expect(AgentProfileService.PROVIDER_GOVERNANCE_CAPABILITIES.claudeAgent).toMatchObject({
      nativeSandbox: "supported",
      networkIsolation: "partial",
      nativeSubagentBounds: "supported",
    });
    expect(AgentProfileService.PROVIDER_GOVERNANCE_CAPABILITIES.codex).toMatchObject({
      nativeSandbox: "supported",
      networkIsolation: "supported",
      nativeSubagentBounds: "partial",
    });

    for (const driver of [
      "acp",
      "cursor",
      "opencode",
      "pi",
      "grok",
      "kiro",
      "muse",
      "fx",
      "antigravity",
    ]) {
      expect(AgentProfileService.PROVIDER_GOVERNANCE_CAPABILITIES[driver]).toEqual({
        nativeSandbox: "unsupported",
        networkIsolation: "unsupported",
        nativeSubagentBounds: "unsupported",
        notes: "Runs unsandboxed on host; T3 bounds apply only to app-owned MCP delegations.",
      });
    }
  });

  it.effect(
    "merges builtin profiles with user overrides and resolves id, handle, and previousHandles",
    () =>
      Effect.gen(function* () {
        const service = yield* AgentProfileService.AgentProfileService;
        const profiles = yield* service.listProfiles();

        const overriddenExplorer = profiles.find((p) => p.id === AgentProfileId.make("explorer"));
        expect(overriddenExplorer?.name).toBe("Custom Explorer");

        const renamed = yield* service.resolveProfile("@old-scout");
        expect(renamed?.id).toBe(AgentProfileId.make("scout"));

        const renamedWithoutAt = yield* service.resolveProfile("legacy-scout");
        expect(renamedWithoutAt?.id).toBe(AgentProfileId.make("scout"));

        const byCurrentHandle = yield* service.resolveProfile("@scout");
        expect(byCurrentHandle?.id).toBe(AgentProfileId.make("scout"));

        const byId = yield* service.resolveProfile("reviewer");
        expect(byId?.handle).toBe("reviewer");

        const missing = yield* service.resolveProfile("@does-not-exist");
        expect(missing).toBeNull();
      }).pipe(
        Effect.provide(
          makeLayer({
            [AgentProfileId.make("explorer")]: {
              id: AgentProfileId.make("explorer"),
              name: "Custom Explorer",
              handle: "explorer",
              instructions: "Custom read-only codebase research.",
              providerTarget: { type: "pool", provider: ProviderDriverKind.make("claudeAgent") },
              maxRuntimeMode: "approval-required",
              sandboxProfile: "workspace-isolated",
              mcpToolGroups: ["project", "thread"],
            },
            [AgentProfileId.make("scout")]: {
              id: AgentProfileId.make("scout"),
              name: "Scout",
              handle: "scout",
              previousHandles: ["old-scout", "legacy-scout"],
              instructions: "Investigate issues and PRs.",
              providerTarget: { type: "pool", provider: ProviderDriverKind.make("codex") },
            },
          }),
        ),
      ),
  );

  it.effect("enforces mcpToolGroups allowlists and defaults to allowing all when omitted", () =>
    Effect.gen(function* () {
      const service = yield* AgentProfileService.AgentProfileService;
      const explorer = yield* service.resolveProfile("@explorer");
      expect(explorer).not.toBeNull();
      expect(service.isToolGroupAllowed(explorer!, "project")).toBe(true);
      expect(service.isToolGroupAllowed(explorer!, "memory")).toBe(true);
      expect(service.isToolGroupAllowed(explorer!, "worktree")).toBe(false);
      expect(service.isToolGroupAllowed(explorer!, "orchestrator")).toBe(false);

      const unrestricted: AgentProfile = {
        id: AgentProfileId.make("builder"),
        name: "Builder",
        handle: "builder",
        instructions: "Build features.",
        providerTarget: { type: "pool", provider: ProviderDriverKind.make("codex") },
      };
      expect(service.isToolGroupAllowed(unrestricted, "orchestrator")).toBe(true);
      expect(service.isToolGroupAllowed(unrestricted, "worktree")).toBe(true);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("injects explicit identity header into profile system prompt", () =>
    Effect.gen(function* () {
      const service = yield* AgentProfileService.AgentProfileService;
      const reviewer = yield* service.resolveProfile("@reviewer");
      expect(reviewer).not.toBeNull();

      const prompt = service.buildProfileSystemPrompt(reviewer!);
      expect(prompt).toContain("You are @reviewer (Reviewer)");
      expect(prompt).toContain(reviewer!.instructions);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "builds clean-context reviewer prompt containing only taskSpec and gitDiff, rejecting round >= 1",
    () =>
      Effect.gen(function* () {
        const service = yield* AgentProfileService.AgentProfileService;

        const round0 = yield* service.buildCleanContextReviewerPrompt({
          taskSpec: "Add fail-closed policy evaluation.",
          gitDiff: "diff --git a/a.ts b/a.ts\n+export const ok = true;",
          builderProvider: "claudeAgent",
          reviewRound: 0,
        });
        expect(round0.allowed).toBe(true);
        expect(round0.reason).toBeUndefined();
        expect(round0.prompt).toContain("Add fail-closed policy evaluation.");
        expect(round0.prompt).toContain("+export const ok = true;");
        expect(round0.prompt).not.toContain("parent conversation");

        const round1 = yield* service.buildCleanContextReviewerPrompt({
          taskSpec: "Add fail-closed policy evaluation.",
          gitDiff: "diff --git a/a.ts b/a.ts\n+export const ok = true;",
          builderProvider: "claudeAgent",
          reviewRound: 1,
        });
        expect(round1.allowed).toBe(false);
        expect(round1.reason).toBe("max_review_rounds_exceeded");
        expect(round1.prompt).toBe("");
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("picks a cross-family reviewer provider distinct from the builder", () =>
    Effect.gen(function* () {
      const service = yield* AgentProfileService.AgentProfileService;

      expect(
        service.pickCrossFamilyReviewerProvider("claudeAgent", ["claudeAgent", "codex", "grok"]),
      ).toBe("codex");
      expect(
        service.pickCrossFamilyReviewerProvider("codex", ["codex", "claudeAgent", "grok"]),
      ).toBe("claudeAgent");
      expect(service.pickCrossFamilyReviewerProvider("claudeAgent", ["claudeAgent", "grok"])).toBe(
        "grok",
      );
      expect(service.pickCrossFamilyReviewerProvider("claudeAgent", ["claudeAgent"])).toBeNull();
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "exports and parses Persona Packs while stripping secret-like tokens and counting redactions",
    () => {
      const leakyProfile: AgentProfile = {
        id: AgentProfileId.make("leaky"),
        name: "Leaky Agent",
        handle: "leaky",
        instructions: [
          "Use OpenAI key sk-proj-1234567890abcdef123456.",
          "GitHub token ghp_abcdefghijklmnopqrstuvwxyz123456.",
          "Slack token xoxb-1234567890-abcdef123456.",
          "AWS key AKIAIOSFODNN7EXAMPLE.",
          "Header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        ].join("\n"),
        providerTarget: { type: "pool", provider: ProviderDriverKind.make("codex") },
      };
      const rawExternalPack = JSON.stringify({
        format: "mncode.persona-pack",
        version: 1,
        exportedAt: "2026-11-28T12:00:00.000Z",
        profiles: [leakyProfile],
      });
      const invalidSchemaJson = JSON.stringify({ format: "wrong", version: 2, profiles: [] });

      return Effect.gen(function* () {
        const service = yield* AgentProfileService.AgentProfileService;

        const exported = service.exportPersonaPack([leakyProfile]);
        expect(exported.redactedCount).toBe(5);
        expect(exported.json).not.toContain("sk-proj-1234567890abcdef123456");
        expect(exported.json).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
        expect(exported.json).not.toContain("xoxb-1234567890-abcdef123456");
        expect(exported.json).not.toContain("AKIAIOSFODNN7EXAMPLE");
        expect(exported.json).not.toContain("eyJhbGciOiJIUzI1NiJ9.payload.sig");
        expect(exported.pack.profiles[0]?.instructions).toContain("[REDACTED]");

        // Also verify parsePersonaPack redacts secrets even if an external file was not exported cleanly.
        const parsed = yield* service.parsePersonaPack(rawExternalPack);
        expect(parsed.redactedCount).toBe(5);
        expect(parsed.pack.profiles[0]?.instructions).not.toContain("sk-proj-");
        expect(parsed.pack.profiles[0]?.instructions).not.toContain("ghp_");
        expect(parsed.pack.profiles[0]?.instructions).not.toContain("xoxb_");
        expect(parsed.pack.profiles[0]?.instructions).not.toContain("xoxb-");
        expect(parsed.pack.profiles[0]?.instructions).not.toContain("AKIAIOSFODNN7EXAMPLE");
        expect(parsed.pack.profiles[0]?.instructions).not.toContain("eyJhbGciOiJIUzI1NiJ9");

        const badJsonExit = yield* Effect.exit(service.parsePersonaPack("{not valid json"));
        expect(Exit.isFailure(badJsonExit)).toBe(true);

        const badSchemaExit = yield* Effect.exit(service.parsePersonaPack(invalidSchemaJson));
        expect(Exit.isFailure(badSchemaExit)).toBe(true);
      }).pipe(Effect.provide(makeLayer()));
    },
  );
});
