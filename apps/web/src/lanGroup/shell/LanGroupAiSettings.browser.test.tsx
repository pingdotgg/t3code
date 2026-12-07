import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  type LanGroupCommand,
  type LanGroupCommandResult,
  type LanGroupId,
  type LanGroupMemberId,
  type LanGroupPersonalAiSettings,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { PersonalAiSettingsPage } from "../ai/PersonalAiSettingsPage";
import { createFakeLanGroupClient } from "../client/fakeClient";
import { setLanGroupClientForTesting } from "../client/hooks";
import { useLanGroupStream } from "./groupStreams";
import { LanGroupSettingsTab } from "./LanGroupSettingsTab";
import type { LanGroupSurface } from "./LanGroupView";

const GROUP = "group-export" as LanGroupId;
const ZHANGSAN = "member-zhangsan" as LanGroupMemberId;
const LISI = "member-lisi" as LanGroupMemberId;
const ENV = EnvironmentId.make("this-computer");
const EXPORT_APP = ProjectId.make("project-export");
const CODEX = ProviderInstanceId.make("codex");

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: CODEX,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-04T00:00:00.000Z",
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        isDefault: true,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              options: [
                { id: "low", label: "Low", isDefault: true },
                { id: "high", label: "High" },
              ],
              currentValue: "low",
            },
          ],
        }),
      },
      { slug: "plain", name: "Plain model", isCustom: false, capabilities: null },
    ],
    skills: [],
    slashCommands: [],
  },
];

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: (() => ENV) as never,
  useEnvironmentProviders: (() => new Map([[ENV, providers]])) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { id: EXPORT_APP, environmentId: ENV, title: "Export app", isScratch: false, archivedAt: null },
  ]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettings: ((selector?: (settings: UnifiedSettings) => unknown) =>
    selector ? selector(DEFAULT_UNIFIED_SETTINGS) : DEFAULT_UNIFIED_SETTINGS) as never,
}));

/** The prototype as `who`, recording the commands and personal AI settings it is sent. */
function fakeClient(who: "zhangsan" | "lisi") {
  localStorage.setItem("t3.lanGroup.fakeAs", who);
  const fake = createFakeLanGroupClient();
  localStorage.removeItem("t3.lanGroup.fakeAs");
  const command = vi.fn(
    (groupId: LanGroupId, next: LanGroupCommand): Promise<LanGroupCommandResult> =>
      fake.command(groupId, next),
  );
  const updatePersonalAi = vi.fn((settings: LanGroupPersonalAiSettings) =>
    fake.updatePersonalAi(settings),
  );
  setLanGroupClientForTesting({ ...fake, command, updatePersonalAi });
  return {
    command,
    /** The settings the last save sent. */
    saved: () => updatePersonalAi.mock.calls.at(-1)?.[0],
    saves: () => updatePersonalAi.mock.calls.length,
    [Symbol.dispose]: () => {
      setLanGroupClientForTesting(null);
      localStorage.removeItem("t3code:lan-group:mentions-only");
    },
  };
}

function SettingsTab({ surface }: { readonly surface: LanGroupSurface }) {
  const { view } = useLanGroupStream(GROUP);
  return view.snapshot === null ? null : (
    <LanGroupSettingsTab groupId={GROUP} snapshot={view.snapshot} surface={surface} />
  );
}

const pick = async (trigger: string, option: RegExp) => {
  await page.getByRole("button", { name: trigger }).click();
  await page.getByRole("option", { name: option }).click();
};

describe("PersonalAiSettingsPage", () => {
  it("sets my AI's default model and effort, offering only the efforts a model has", async () => {
    using client = fakeClient("lisi");
    await using _screen = await render(<PersonalAiSettingsPage />);
    const model = page.getByRole("button", { name: "Model for my AI" });
    await expect.element(model).toHaveTextContent("Project default");
    await expect
      .element(page.getByText(/^Now: GPT-5\.4 · Low, the project's default for new threads$/))
      .toBeVisible();

    await pick("Model for my AI", /Plain model/);
    await vi.waitFor(() =>
      expect(client.saved()?.modelSelection).toEqual({ instanceId: CODEX, model: "plain" }),
    );
    // Every other setting stays as it was.
    expect(client.saved()?.autoAcceptFrom).toHaveLength(1);
    expect(client.saved()?.enabled).toBe(true);
    await expect.element(model).toHaveTextContent("Plain model");
    expect(page.getByRole("button", { name: "Low", exact: true }).query()).toBeNull();

    await pick("Model for my AI", /GPT-5\.4/);
    await page.getByRole("button", { name: "Low", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^High/ }).click();
    await vi.waitFor(() =>
      expect(client.saved()?.modelSelection).toEqual({
        instanceId: CODEX,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      }),
    );

    // Another model starts without the old one's effort.
    await pick("Model for my AI", /Plain model/);
    await vi.waitFor(() =>
      expect(client.saved()?.modelSelection).toEqual({ instanceId: CODEX, model: "plain" }),
    );
    await page.getByRole("button", { name: "Use the project's default model" }).click();
    await vi.waitFor(() => expect(client.saved()?.modelSelection).toBeNull());
    await expect.element(model).toHaveTextContent("Project default");
  });
});

describe("LanGroupSettingsTab", () => {
  it("sets what my AI uses in this group, keeping my other settings and groups", async () => {
    using client = fakeClient("lisi");
    await using _screen = await render(<SettingsTab surface="app" />);
    const mine = page.getByRole("region", { name: "My AI in this group" });
    await expect
      .element(mine.getByText("No project yet. Tasks for your AI wait until one is set."))
      .toBeVisible();

    await mine.getByRole("combobox", { name: "Project for my AI in this group" }).click();
    await page.getByRole("option", { name: "Export app" }).click();
    await vi.waitFor(() =>
      expect(client.saved()?.groups).toEqual([
        {
          groupId: GROUP,
          projectId: EXPORT_APP,
          modelSelection: null,
          requesterMayApprove: true,
          trustedDispatchers: [],
        },
      ]),
    );
    await expect.element(mine.getByText("Now: Export app, set for this group")).toBeVisible();

    await expect
      .element(mine.getByRole("button", { name: "Model for my AI in this group" }))
      .toHaveTextContent("Use default");
    await expect
      .element(mine.getByText("Now: GPT-5.4 · Low, the project's default for new threads"))
      .toBeVisible();
    await pick("Model for my AI in this group", /Plain model/);
    await expect.element(mine.getByText("Now: Plain model, set for this group")).toBeVisible();

    await mine
      .getByRole("switch", { name: "The person who asked can approve my AI's requests" })
      .click();
    // 小王 joined from a browser: no AI to trust.
    expect(mine.getByRole("checkbox", { name: "小王's AI" }).query()).toBeNull();
    await mine.getByRole("checkbox", { name: "张三's AI" }).click();
    await vi.waitFor(() =>
      expect(client.saved()?.groups).toEqual([
        {
          groupId: GROUP,
          projectId: EXPORT_APP,
          modelSelection: { instanceId: CODEX, model: "plain" },
          requesterMayApprove: false,
          trustedDispatchers: [ZHANGSAN],
        },
      ]),
    );
    expect(client.saved()?.autoAcceptFrom).toHaveLength(1);

    await page.getByRole("switch", { name: "Only alert me when I'm @-mentioned" }).click();
    expect(JSON.parse(localStorage.getItem("t3code:lan-group:mentions-only") ?? "[]")).toEqual([
      GROUP,
    ]);
  });

  it("lets the owner pick the group AI's model and whose AI may hand it work", async () => {
    using client = fakeClient("zhangsan");
    await using _screen = await render(<SettingsTab surface="app" />);
    const groupAi = page.getByRole("region", { name: "Group AI" });
    await expect
      .element(groupAi.getByRole("button", { name: "Group AI model" }))
      .toHaveTextContent("Project default");
    await pick("Group AI model", /Plain model/);
    await groupAi.getByRole("checkbox", { name: "李四's AI" }).click();
    await groupAi
      .getByRole("switch", { name: "The person who asked can approve the group AI's requests" })
      .click();
    await vi.waitFor(() =>
      expect(client.command.mock.calls.map(([, sent]) => sent)).toEqual([
        { type: "group.update", groupAiModel: { instanceId: CODEX, model: "plain" } },
        { type: "group.update", groupAiTrustedDispatchers: [LISI] },
        { type: "group.update", groupAiRequesterMayApprove: false },
      ]),
    );
  });

  it("shows neither my AI nor the group AI's model in a browser", async () => {
    using client = fakeClient("zhangsan");
    await using screen = await render(<SettingsTab surface="browser" />);
    await expect
      .element(page.getByRole("switch", { name: "Only alert me when I'm @-mentioned" }))
      .toBeVisible();
    expect(screen.getByRole("region", { name: "My AI in this group" }).query()).toBeNull();
    expect(page.getByRole("button", { name: "Group AI model" }).query()).toBeNull();
    expect(client.saves()).toBe(0);
  });
});
