// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  defaultWorkBuddyHome,
  loadWorkBuddyMemoryPrompt,
  resolveConfiguredWorkBuddyHome,
  resolveWorkBuddyHomeDir,
} from "./memory.ts";

describe("WorkBuddy memory", () => {
  it("resolves configured home directories in precedence order", () => {
    const homeDir = NodePath.join(NodeOS.tmpdir(), "wb-home");
    expect(
      resolveConfiguredWorkBuddyHome("~/custom-wb", { WORKBUDDY_HOME: "/ignored" }, homeDir),
    ).toBe(NodePath.join(homeDir, "custom-wb"));
    expect(
      resolveConfiguredWorkBuddyHome(
        "",
        { WORKBUDDY_HOME: "/from-workbuddy-env", CODEBUDDY_CONFIG_DIR: "/ignored" },
        homeDir,
      ),
    ).toBe("/from-workbuddy-env");
    expect(
      resolveConfiguredWorkBuddyHome("", { CODEBUDDY_CONFIG_DIR: "/from-codebuddy-env" }, homeDir),
    ).toBe("/from-codebuddy-env");
    expect(defaultWorkBuddyHome(homeDir)).toBe(NodePath.join(homeDir, ".workbuddy-ai"));
  });

  it.effect("falls back from ~/.workbuddy-ai to ~/.codebuddy when present", () =>
    Effect.gen(function* () {
      const homeRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wb-home-"));
      try {
        const codeBuddyDir = NodePath.join(homeRoot, ".codebuddy");
        NodeFS.mkdirSync(codeBuddyDir, { recursive: true });
        const first = yield* resolveWorkBuddyHomeDir(undefined, {}).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeRoot),
        );
        expect(first).toBe(codeBuddyDir);

        const workBuddyDir = NodePath.join(homeRoot, ".workbuddy-ai");
        NodeFS.mkdirSync(workBuddyDir, { recursive: true });
        const second = yield* resolveWorkBuddyHomeDir(undefined, {}).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeRoot),
        );
        expect(second).toBe(workBuddyDir);
      } finally {
        NodeFS.rmSync(homeRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("loads core and daily memory files and respects max char limit", () =>
    Effect.gen(function* () {
      const configDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wb-memory-"));
      try {
        NodeFS.writeFileSync(NodePath.join(configDir, "IDENTITY.md"), "Name: Buddy");
        NodeFS.writeFileSync(NodePath.join(configDir, "SOUL.md"), "Tone: Direct");
        NodeFS.writeFileSync(NodePath.join(configDir, "USER.md"), "Prefers Chinese");
        NodeFS.writeFileSync(
          NodePath.join(configDir, "MEMORY.md"),
          `Project uses Effect v4 ${"x".repeat(400)}`,
        );
        NodeFS.mkdirSync(NodePath.join(configDir, "memory"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(configDir, "memory", "2026-11-26.md"), "Recent note");

        const full = yield* loadWorkBuddyMemoryPrompt(configDir);
        expect(full).toContain("IDENTITY.md");
        expect(full).toContain("Name: Buddy");
        expect(full).toContain("Tone: Direct");
        expect(full).toContain("Prefers Chinese");
        expect(full).toContain("Project uses Effect v4");
        expect(full).toContain("Recent note");

        const capped = yield* loadWorkBuddyMemoryPrompt(configDir, 220);
        expect(capped).toBeDefined();
        expect(capped).toContain("[truncated]");
        expect(capped!.length).toBeLessThan(full!.length);
      } finally {
        NodeFS.rmSync(configDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
