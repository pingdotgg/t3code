import {
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type PluginManifest,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { poolFallback, resolvePluginRole } from "./ProviderToolPolicy.ts";

const codex = ProviderInstanceId.make("codex");
const backup = ProviderInstanceId.make("codex_backup");
const ready = ProviderInstanceId.make("codex_ready");
const projectId = ProjectId.make("project");
const model = { instanceId: codex, model: "example" };
const manifest: PluginManifest = {
  apiVersion: 1,
  id: "provider-tools",
  name: "Provider tools",
  version: "1",
  contributes: {
    providerTools: {
      roles: [
        { role: "review", selection: model },
        { role: "review", projectId, selection: { ...model, instanceId: ready } },
      ],
      accountPools: [{ members: [codex, backup, ready] }],
    },
  },
};

const provider = (instanceId: ProviderInstanceId, exhausted = false): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [{ slug: "example", name: "Example", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...(exhausted
    ? {
        usageLimits: {
          checkedAt: "2026-12-01T00:00:00.000Z",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        },
      }
    : {}),
});

describe("plugin provider policies", () => {
  it("prefers a project role while respecting an explicit provider and model", () => {
    expect(
      resolvePluginRole([manifest], projectId, { task: "review", role: "review" }).target,
    ).toEqual({ providerInstanceId: ready, model: model.model });
    const explicit = { providerInstanceId: backup, model: "custom" };
    expect(
      resolvePluginRole([manifest], projectId, { task: "review", role: "review", target: explicit })
        .target,
    ).toEqual(explicit);
  });

  it("skips exhausted and incompatible accounts when recovering the same model", () => {
    const providers = [provider(codex), provider(backup, true), provider(ready)];
    expect(poolFallback([manifest], providers, model, Date.parse("2026-12-01T01:00:00Z"))).toEqual({
      ...model,
      instanceId: ready,
    });
    expect(poolFallback([manifest], providers, { ...model, model: "missing" }, 0)).toBeUndefined();
    expect(poolFallback([], providers, model, 0)).toBeUndefined();
  });
});
