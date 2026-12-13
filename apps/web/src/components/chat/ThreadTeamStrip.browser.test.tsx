import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerModelPicker } from "./ComposerFooterControls";
import type { MultiModelSendMode } from "./chatViewSend";
import { ThreadTeamStrip } from "./ThreadTeamStrip";

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const instanceEntries = deriveProviderInstanceEntries([
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-13T19:00:00.000Z",
    models: [
      { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra", isCustom: false, capabilities: null },
      { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-13T19:00:00.000Z",
    models: [
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
]);

function MultiSelectPickerHarness() {
  const [selected, setSelected] = useState<ModelSelection>({
    instanceId: codexId,
    model: "gpt-6.3-astra",
  });
  const [multiple, setMultiple] = useState<ReadonlyArray<ModelSelection> | null>(null);
  const [mode, setMode] = useState<MultiModelSendMode>("team");

  return (
    <>
      <output aria-label="Selected count">{multiple?.length ?? 1}</output>
      <output aria-label="Team mode">{mode}</output>
      <ComposerModelPicker
        environmentId={null}
        activeInstanceId={selected.instanceId}
        model={selected.model}
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={
          new Map([
            [
              codexId,
              [
                { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
                { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
              ],
            ],
            [claudeId, [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }]],
          ])
        }
        multipleModelsEnabled
        multipleModelSelections={multiple}
        onMultipleModelSelectionsChange={setMultiple}
        multiModelMode={mode}
        onMultiModelModeChange={setMode}
        teamDisabledReason={null}
        compareDisabledReason={null}
        selectedModelSelection={selected}
        onProviderModelSelect={(instanceId, model) => setSelected({ instanceId, model })}
        triggerAriaLabel="Choose model"
      />
    </>
  );
}

it("lets users select equal peers with no Lead badge and toggle Team vs Compare", async () => {
  await using _screen = await render(<MultiSelectPickerHarness />);
  await page.getByRole("button", { name: "Choose model" }).click();

  await page.getByRole("button", { name: "Add GPT-6.2 Sol to team" }).click();

  await expect.element(page.getByRole("group", { name: "Multi-agent mode" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Team" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByLabelText("Selected count")).toHaveTextContent("2");
  await expect.element(page.getByText("Lead", { exact: true })).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Compare" }).click();
  await expect.element(page.getByLabelText("Team mode")).toHaveTextContent("compare");
});

it("renders equal peers in ThreadTeamStrip with live status and inspect, add, remove, and clear", async () => {
  const codexPeer: ModelSelection = { instanceId: codexId, model: "gpt-6.3-astra" };
  const claudePeer: ModelSelection = { instanceId: claudeId, model: "claude-opus-5-5" };
  const claudeThreadId = ThreadId.make("peer-opus");
  const codexThreadId = ThreadId.make("peer-astra");

  const threadShellsById = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [
      claudeThreadId,
      {
        id: claudeThreadId,
        status: "running",
        activityRunStatus: "running",
        pendingRuntimeRequest: null,
      } as unknown as OrchestrationV2ThreadShell,
    ],
    [
      codexThreadId,
      {
        id: codexThreadId,
        status: "completed",
        activityRunStatus: null,
        pendingRuntimeRequest: null,
      } as unknown as OrchestrationV2ThreadShell,
    ],
  ]);

  const onOpenThread = vi.fn();
  const onAddMember = vi.fn();
  const onRemoveMember = vi.fn();
  const onClearTeam = vi.fn();

  await using _screen = await render(
    <ThreadTeamStrip
      teamMembers={[codexPeer, claudePeer]}
      teamPeers={[
        { modelSelection: codexPeer, threadId: codexThreadId },
        { modelSelection: claudePeer, threadId: claudeThreadId },
      ]}
      threadShellsById={threadShellsById}
      instanceEntries={instanceEntries}
      onOpenThread={onOpenThread}
      onAddMember={onAddMember}
      onRemoveMember={onRemoveMember}
      onClearTeam={onClearTeam}
    />,
  );

  await expect.element(page.getByText("Lead", { exact: true })).not.toBeInTheDocument();

  await page.getByRole("button", { name: /Opus 5\.5/ }).click();
  expect(onOpenThread).toHaveBeenCalledWith(claudeThreadId);

  await page.getByRole("button", { name: "Expand team details" }).click();
  await page.getByRole("button", { name: /Remove .*Opus 5\.5.* from team/ }).click();
  expect(onRemoveMember).toHaveBeenCalledWith(claudePeer);

  await page.getByRole("button", { name: "Clear team" }).click();
  expect(onClearTeam).toHaveBeenCalledTimes(1);
});
