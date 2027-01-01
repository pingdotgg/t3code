import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { createSettingsSaveReporter, droppedSettingKeys } from "./settingsSaveQueue.ts";

it("reports a tool approval revoke only when the server kept the approval", () => {
  const approval = {
    projectId: ProjectId.make("project"),
    instanceId: ProviderInstanceId.make("codex"),
    server: "t3-code" as const,
    tool: "read_file",
  };
  const previous = { ...DEFAULT_SERVER_SETTINGS, codexMcpToolApprovals: [approval] };
  const patch = { revokeCodexMcpToolApprovals: [approval] };

  expect(
    droppedSettingKeys({ previous, patch }, applyServerSettingsPatch(previous, patch)),
  ).toEqual([]);
  expect(droppedSettingKeys({ previous, patch }, previous)).toEqual([
    "revokeCodexMcpToolApprovals",
  ]);
});

it("shows each machine's dropped setting after the previous alert closes", async () => {
  const shown: string[] = [];
  const first = Promise.withResolvers<void>();
  const report = createSettingsSaveReporter(async (message) => {
    shown.push(message);
    if (shown.length === 1) await first.promise;
  });
  const previous = { ...DEFAULT_SERVER_SETTINGS, backgroundCompactionEnabled: false };
  const patch = { backgroundCompactionEnabled: true };
  const dropped = AsyncResult.success(previous);
  const desk = report({ label: "Desk", previous, patch }, dropped, mSource);
  const laptop = report({ label: "Laptop", previous, patch }, dropped, mSource);

  await Promise.resolve();
  expect(shown).toEqual([expect.stringContaining("Desk: This environment does not support")]);
  first.resolve();
  await Promise.all([desk, laptop]);
  expect(shown[1]).toContain("Laptop: This environment does not support");
});
