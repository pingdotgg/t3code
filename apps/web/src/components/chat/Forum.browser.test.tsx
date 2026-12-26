import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SwarmTeam } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ForumPreset } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { TeamComposer } from "./TeamComposer";
import { ForumRoom, InlineAllHandsPanel } from "./ForumRoom";

const instanceId = ProviderInstanceId.make("codex");
const lead = { instanceId, model: "gpt-5.4" };
const roster: SwarmTeam = {
  mode: "forum",
  kind: "code",
  pool: [],
  autoSize: false,
  skills: [],
  sources: [],
  evaluation: "none",
  synthesis: false,
  helpers: [
    {
      id: "6f482735-367c-4a2b-b546-25d5e4d9403e",
      role: "Reviewer",
      instructions: "",
      target: { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-helium" },
    },
  ],
  forum: { chair: lead, evaluator: "decision", autonomous: false, maxPosts: 12 },
};
function styles(dark = false) {
  const root = document.documentElement;
  const previous = root.classList.contains("dark");
  if (dark) root.classList.add("dark");
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return {
    [Symbol.dispose]: () => {
      style.remove();
      root.classList.toggle("dark", previous);
    },
  };
}

it("keeps unavailable All Hands pins, saves separately, and applies exactly once to a draft", async () => {
  using _css = styles();
  const change = vi.fn(),
    save = vi.fn(async () => {});
  const capabilities = {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        role: "reasoning",
        type: "select",
        label: "Reasoning",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
    ],
  } as const;
  const models = [
    { slug: lead.model, name: "GPT 5.4", isCustom: false, capabilities },
    { slug: "custom/full-slug", name: "Custom", isCustom: false, capabilities },
  ];
  const picker = {
    environmentId: null,
    lockedProvider: null,
    instanceEntries: deriveProviderInstanceEntries([
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models,
        slashCommands: [],
        skills: [],
      },
    ]),
    modelOptionsByInstance: new Map([[instanceId, models]]),
  };
  await using screen = await render(
    <TeamComposer
      value={null}
      prompt="Existing prompt"
      disabled={false}
      scopeKey="test"
      lead={lead}
      picker={picker}
      skills={[]}
      sources={[]}
      maxHelpers={8}
      forumDefaults={roster}
      onSaveForum={save}
      onChange={change}
    />,
  );
  await page.viewport(920, 800);
  await screen.getByRole("button", { name: "Configure swarm" }).click();
  await page.getByRole("button", { name: "All Hands" }).click();
  const apply = page.getByRole("button", { name: "Apply once" });
  await expect.element(apply).toBeDisabled();
  await expect.element(page.getByText(/gemini-helium/).first()).toBeVisible();
  await page
    .getByRole("button", { name: /member model/i })
    .first()
    .click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Custom");
  await page.screenshot({ path: "__screenshots__/all-hands-picker.png" });
  const custom = page.getByRole("option", { name: /Custom|full-slug/ }).first();
  await custom.hover();
  await custom.getByRole("button", { name: "Reasoning: High" }).click();
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(apply).toBeEnabled();
  await page.getByRole("button", { name: "Chair model" }).click();
  await search.fill("Custom");
  await custom.hover();
  await custom.getByRole("button", { name: "Reasoning: Low" }).click();
  await expect.element(search).not.toBeInTheDocument();
  await button("Gemini Decision 2").click();
  await page.getByRole("menuitem", { name: "Custom model", exact: true }).click();
  await page.getByRole("button", { name: "Evaluator model" }).click();
  await search.fill("GPT 5.4");
  const evaluator = page.getByRole("option", { name: /GPT 5.4/ }).first();
  await evaluator.hover();
  await evaluator.getByRole("button", { name: "Reasoning: High" }).click();
  await expect.element(search).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Save as default" }).click();
  await expect.element(page.getByText("Saved as default.")).toBeVisible();
  expect(change).not.toHaveBeenCalled();
  const pin = (model: string, value: string) => ({
    instanceId,
    model,
    options: [{ id: "reasoningEffort", value }],
  });
  const roles = {
    chair: pin("custom/full-slug", "low"),
    evaluator: pin(lead.model, "high"),
  };
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      helpers: [expect.objectContaining({ target: pin("custom/full-slug", "high") })],
      forum: expect.objectContaining({ ...roles, maxPosts: 12 }),
    }),
  );
  await page.getByRole("spinbutton", { name: "Discussion limit" }).fill("14");
  for (const width of [920, 390]) {
    await page.viewport(width, 800);
    const picked = page.getByRole("button", { name: "Evaluator model" });
    await page.screenshot({ path: `__screenshots__/all-hands-setup-${width}.png` });
    expect(picked.element().textContent).toContain("High");
    expect(picked.element().textContent).toContain("5.4");
    expect(picked.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(24);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  }
  await apply.click();
  expect(save).toHaveBeenCalledTimes(1);
  expect(change).toHaveBeenCalledWith(
    expect.objectContaining({
      mode: "forum",
      forum: expect.objectContaining({ ...roles, maxPosts: 14 }),
    }),
  );
});

const button = (name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });
const presetName = () => page.getByRole("textbox", { name: "Preset name" });
const limit = () => page.getByRole("spinbutton", { name: "Discussion limit" });

function PresetFixture(props: {
  onSave: (items: readonly ForumPreset[]) => Promise<void>;
  onDefault: (team: SwarmTeam) => Promise<void>;
  onApply: (team: SwarmTeam | null) => void;
  initial?: readonly ForumPreset[];
}) {
  const [presets, setPresets] = useState<readonly ForumPreset[] | null>(props.initial ?? null);
  const antigravity = ProviderInstanceId.make("antigravity");
  const model = (slug: string, name: string, id: string, value: string) =>
    ({
      slug,
      name,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id,
            type: "select",
            role: "reasoning",
            label: "Reasoning",
            options: [{ id: value, label: value === "high" ? "High" : "Extra High" }],
          },
        ],
      },
    }) as const;
  const models = [
    model(lead.model, "GPT 5.4", "reasoningEffort", "high"),
    model("gpt-6.3-astra", "6.3 Astra", "reasoningEffort", "xhigh"),
  ];
  const gems = [
    model("gemini-helium", "Helium", "thought_level", "high"),
    model("gemini-4-neon", "Neon", "thought_level", "high"),
  ];
  const provider = {
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    slashCommands: [],
    skills: [],
  } as const;
  return (
    <TeamComposer
      value={null}
      prompt="Keep this prompt"
      disabled={false}
      scopeKey="preset-test"
      lead={lead}
      skills={[]}
      sources={[]}
      maxHelpers={8}
      picker={{
        environmentId: null,
        lockedProvider: null,
        instanceEntries: deriveProviderInstanceEntries([
          { ...provider, instanceId, driver: ProviderDriverKind.make("codex"), models },
          {
            ...provider,
            instanceId: antigravity,
            driver: ProviderDriverKind.make("antigravity"),
            models: gems,
          },
        ]),
        modelOptionsByInstance: new Map([
          [instanceId, models],
          [antigravity, gems],
        ]),
      }}
      forumPresets={presets}
      forumDefaults={{
        ...roster,
        forum: { chair: lead, evaluator: "decision", autonomous: true, maxPosts: 12 },
      }}
      onSaveForumPresets={async (items) => {
        await props.onSave(items);
        setPresets(items);
      }}
      onSaveForum={props.onDefault}
      onChange={props.onApply}
    />
  );
}

it("loads three All Hands starter teams without writing the default or starting a discussion", async () => {
  using _css = styles(true);
  const save = vi.fn(async () => {}),
    onDefault = vi.fn(async () => {}),
    apply = vi.fn<(team: SwarmTeam | null) => void>();
  await using screen = await render(
    <PresetFixture onSave={save} onDefault={onDefault} onApply={apply} />,
  );
  await page.viewport(920, 800);
  await screen.getByRole("button", { name: "Configure swarm" }).click();
  await button("All Hands").click();
  await button(/Presets · 3/).click();
  const quick = button("Load Quick call").element();
  expect(quick.querySelectorAll("[data-model]")).toHaveLength(2);
  expect(quick.getAttribute("aria-description")).toContain("Neon ×2 · Helium ×3");
  expect(button("Load Design review").element().getAttribute("aria-description")).toContain(
    "Neon ×2 · Astra ×2 · Helium ×3",
  );
  const deep = button("Load Deep dive").element();
  expect(
    Array.from(deep.querySelectorAll("[data-model]"), (icon) => icon.getAttribute("data-model")),
  ).toEqual(["gpt-6.3-astra", "gemini-4-neon", "gemini-helium"]);
  expect(deep.getAttribute("aria-description")).toContain(
    "Chair: Astra · Astra ×3 · Neon ×3 · Helium ×3",
  );
  expect(deep.textContent).toContain("Helium ×3");
  for (const width of [920, 390]) {
    await page.viewport(width, 800);
    await expect.element(button("Load Deep dive")).toBeVisible();
    await page.screenshot({ path: `__screenshots__/presets-${width}.png` });
    const panel = document.querySelector("[data-swarm-panel]")!;
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    expect(deep.scrollWidth).toBeLessThanOrEqual(deep.clientWidth);
    expect(deep.querySelector("[data-model]")!.getBoundingClientRect().right).toBeLessThan(
      deep.querySelector("b")!.getBoundingClientRect().left,
    );
  }
  await button("Load Quick call").click();
  await expect.element(limit()).toHaveValue(8);
  expect(page.getByRole("textbox", { name: "Member role" }).elements()).toHaveLength(4);
  await expect.element(button("Apply once")).toBeEnabled();
  await button(/Presets · 3/).click();
  await button("Load Design review").click();
  await expect.element(limit()).toHaveValue(16);
  expect(page.getByRole("textbox", { name: "Member role" }).elements()).toHaveLength(6);
  await expect
    .element(page.getByRole("textbox", { name: "Member role" }).first())
    .toHaveValue("User flow");
  await button(/Presets · 3/).click();
  await button("Load Deep dive").click();
  await expect.element(limit()).toHaveValue(24);
  expect(page.getByRole("textbox", { name: "Member role" }).elements()).toHaveLength(8);
  expect(button("Chair model").element().textContent).toMatch(/Astra\s*Extra High/);
  const members = Array.from(document.querySelectorAll<HTMLElement>("[data-forum-member]"));
  const chair = document.querySelector<HTMLElement>("[data-forum-chair]")!;
  expect(members).toHaveLength(8);
  for (const [width, columns] of [
    [390, 1],
    [630, 2],
    [1068, 3],
  ] as const) {
    await page.viewport(width, 850);
    await expect
      .poll(() => new Set([chair, ...members].map((node) => node.offsetLeft)).size)
      .toBe(columns);
    await page.screenshot({ path: `__screenshots__/roster-${width}.png` });
    for (const card of [chair, ...members])
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  }
  expect(chair.offsetTop).toBe(members[1]?.offsetTop);
  expect(new Set(members.map((m) => m.offsetTop)).size).toBe(3);
  const instructions = page.getByRole("textbox", { name: "Member instructions" });
  await expect.element(instructions).not.toBeInTheDocument();
  await button("Instructions: Architecture").click();
  await expect.element(instructions).toBeVisible();
  const editor = instructions.element().getBoundingClientRect();
  expect(editor.width).toBeGreaterThan(chair.clientWidth * 2);
  expect(editor.top).toBeGreaterThan(chair.getBoundingClientRect().bottom);
  expect(editor.bottom).toBeLessThan(members[2]!.getBoundingClientRect().top);
  await page.screenshot({ path: "__screenshots__/roster-edit.png" });
  await instructions.fill("Trace the interfaces first.");
  await button("Instructions: Data integrity").click();
  await expect
    .element(instructions)
    .toHaveValue(
      "Trace writes and retries. Identify where data could be lost, duplicated or made inconsistent.",
    );
  await button("Instructions: Architecture").click();
  await expect.element(instructions).toHaveValue("Trace the interfaces first.");
  await button("Instructions: Architecture").click();
  expect(apply).not.toHaveBeenCalled();
  await button("Apply once").click();
  expect(apply).toHaveBeenCalledWith(
    expect.objectContaining({
      forum: expect.objectContaining({
        autonomous: false,
        maxPosts: 24,
        evaluator: "decision",
        chair: expect.objectContaining({ model: "gpt-6.3-astra" }),
      }),
    }),
  );
  const seats = apply.mock.calls[0]?.[0]?.helpers ?? [];
  expect(seats[0]?.instructions).toBe("Trace the interfaces first.");
  expect(new Set(seats.map((seat) => seat.id)).size).toBe(8);
  expect(new Set(seats.map((seat) => seat.role)).size).toBe(8);
  expect(new Set(seats.map((seat) => seat.instructions)).size).toBe(8);
  expect(seats.filter((seat) => seat.target?.model === "gemini-helium")).toHaveLength(3);
  expect(seats.filter((seat) => seat.target?.model === "gemini-4-neon")).toHaveLength(3);
  expect(seats.filter((seat) => seat.target?.model === "gpt-6.3-astra")).toHaveLength(2);
  expect(save).not.toHaveBeenCalled();
  expect(onDefault).not.toHaveBeenCalled();
});

it("saves, retries, renames, edits and deletes All Hands presets independently", async () => {
  using _css = styles();
  const save = vi
    .fn(async (_items: readonly ForumPreset[]) => {})
    .mockRejectedValueOnce(new Error("Offline"));
  const onDefault = vi.fn(async () => {}),
    apply = vi.fn();
  await using screen = await render(
    <PresetFixture initial={[]} onSave={save} onDefault={onDefault} onApply={apply} />,
  );
  await page.viewport(920, 800);
  await screen.getByRole("button", { name: "Configure swarm" }).click();
  await button("All Hands").click();
  await button(/Presets · 0/).click();
  await expect.element(page.getByText(/No presets yet/)).toBeVisible();
  await button("Save preset").click();
  await expect.element(button("Save preset")).toBeDisabled();
  await presetName().fill("  My team  ");
  await button("Save preset").click();
  await expect.element(page.getByText(/Your changes are still here/)).toBeVisible();
  await expect.element(presetName()).toHaveValue("  My team  ");
  await button("Save preset").click();
  await expect.element(button("Load My team")).toBeVisible();
  expect(save.mock.calls[1]?.[0][0]?.team.forum?.autonomous).toBe(false);
  await button("Save preset").click();
  await presetName().fill("MY TEAM");
  await expect.element(button("Save preset")).toBeDisabled();
  const cancel = page
    .getByRole("group", { name: "Presets" })
    .getByRole("button", { name: "Cancel" });
  await cancel.click();
  await button("Edit My team").click();
  await presetName().fill("Review");
  await page.getByRole("textbox", { name: "Member role" }).fill("Researcher");
  await limit().fill("19");
  await button("Update preset").click();
  await expect.element(button("Load Review")).toBeVisible();
  const edited = button("Load Review").element();
  expect(edited.querySelectorAll("[data-model]")).toHaveLength(2);
  expect(edited.getAttribute("aria-description")).toContain("GPT 5.4 ×1 · Helium ×1");
  expect(edited.textContent).toContain("19 posts");
  expect(save.mock.calls[2]?.[0]).toHaveLength(1);
  expect(save.mock.calls[2]?.[0][0]?.team.forum?.maxPosts).toBe(19);
  expect(save.mock.calls[2]?.[0][0]?.team.helpers[0]?.role).toBe("Researcher");
  await button("Edit Review").click();
  await limit().fill("7");
  await cancel.click();
  await expect.element(limit()).toHaveValue(19);
  await button("Delete Review").click();
  await cancel.click();
  await button("Delete Review").click();
  await button("Delete preset").click();
  await expect.element(button(/Presets · 0/)).toBeVisible();
  expect(save).toHaveBeenLastCalledWith([]);
  expect(onDefault).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
});

it("renders an attributed handoff and retains the human reply if delivery fails", async () => {
  using _css = styles();
  const parent = ThreadId.make("parent");
  const room = ThreadId.make("forum:room:test");
  const now = DateTime.makeUnsafe(1000);
  const common = {
    threadId: room,
    nodeId: null,
    runId: null,
    streaming: false,
    createdAt: now,
    updatedAt: now,
    attachments: [],
    creationSource: "server",
    createdBy: "agent",
    role: "assistant",
  } as const;
  const messages: OrchestrationV2ConversationMessage[] = [
    {
      ...common,
      id: MessageId.make("open"),
      forum: { kind: "open", sequence: 1, author: parent, requestId: "open", roster },
      text: "Which route keeps the bridge open?",
    },
    {
      ...common,
      id: MessageId.make("finding"),
      forum: {
        kind: "finding",
        sequence: 2,
        author: ThreadId.make("forum:peer:test:0"),
        requestId: "post",
      },
      text: "#2 · Member 1 · Reviewer · antigravity/gemini-helium · finding\n\nThe west route keeps both lanes open.",
    },
  ];
  const post = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(undefined),
    stop = vi.fn(),
    go = vi.fn();
  await using screen = await render(
    <div className="flex h-screen flex-col">
      <ForumRoom
        providers={[]}
        messages={messages}
        canOperate
        onPost={post}
        onStop={stop}
        onParent={go}
      />
    </div>,
  );
  await expect.element(screen.getByText("Context handoff")).toBeVisible();
  await screen.getByRole("button", { name: "Reply to message #2" }).click();
  const draft = screen.getByRole("textbox");
  await draft.fill("Check the east route too.");
  const send = screen.getByRole("button", { name: "Post", exact: true });
  await send.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Offline");
  await expect.element(draft).toHaveValue("Check the east route too.");
  await send.click();
  expect(post).toHaveBeenLastCalledWith("Check the east route too.", 2);
  await expect.element(draft).toHaveValue("");
  for (const width of [390, 920]) {
    await page.viewport(width, 740);
    await page.screenshot({ path: `__screenshots__/all-hands-room-${width}.png` });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  }
  await screen.getByRole("button", { name: "Parent task" }).click();
  expect(go).toHaveBeenCalledWith(parent);
  await screen.getByRole("button", { name: "Stop" }).click();
  expect(stop).toHaveBeenCalledOnce();
});

it("renders InlineAllHandsPanel inline inside a parent thread with handoff header and collapse toggle", async () => {
  using _css = styles();
  const parent = ThreadId.make("parent");
  const room = ThreadId.make("forum:room:inline");
  const now = DateTime.makeUnsafe(1000);
  const common = {
    threadId: room,
    nodeId: null,
    runId: null,
    streaming: false,
    createdAt: now,
    updatedAt: now,
    attachments: [],
    creationSource: "server",
    createdBy: "agent",
    role: "assistant",
  } as const;
  const messages: OrchestrationV2ConversationMessage[] = [
    {
      ...common,
      id: MessageId.make("open"),
      forum: { kind: "open", sequence: 1, author: parent, requestId: "open", roster },
      text: "Which route keeps the bridge open?",
    },
    {
      ...common,
      id: MessageId.make("finding"),
      forum: {
        kind: "finding",
        sequence: 2,
        author: ThreadId.make("forum:peer:inline:0"),
        requestId: "post",
      },
      text: "#2 · Member 1 · Reviewer · antigravity/gemini-helium · finding\n\nThe west route keeps both lanes open.",
    },
  ];
  const post = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);
  await page.viewport(920, 720);
  document.documentElement.classList.add("dark");
  await using screen = await render(
    <div className="flex flex-col gap-3 bg-background p-4 text-foreground">
      <div data-testid="inline-pending">
        <InlineAllHandsPanel
          messages={[]}
          providers={[]}
          canOperate
          defaultExpanded={false}
          onPost={post}
          onStop={stop}
        />
      </div>
      <div data-testid="inline-active">
        <InlineAllHandsPanel
          messages={messages}
          providers={[]}
          canOperate
          onPost={post}
          onStop={stop}
        />
      </div>
    </div>,
  );
  await expect.element(screen.getByText("Context handoff pending")).toBeVisible();
  await expect.element(screen.getByText("The west route keeps both lanes open.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Parent task" })).not.toBeInTheDocument();
  await page.screenshot({
    path: "D:/__CODING/open-source/forks/t3code/tmp/inline-all-hands-920-dark.png",
  });
  await screen.getByRole("button", { name: "Collapse All Hands" }).click();
  await expect
    .element(screen.getByText("The west route keeps both lanes open."))
    .not.toBeInTheDocument();
  document.documentElement.classList.remove("dark");
  await page.viewport(390, 720);
  await screen.getByRole("button", { name: "Expand All Hands" }).first().click();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  await page.screenshot({
    path: "D:/__CODING/open-source/forks/t3code/tmp/inline-all-hands-390-light.png",
  });
  await screen.unmount();
});

it("auto-collapses closed InlineAllHandsPanel once messages arrive and omits empty embedded header strips", async () => {
  using _css = styles(true);
  const parent = ThreadId.make("parent");
  const room = ThreadId.make("forum:room:closed-load");
  const now = DateTime.makeUnsafe(1000);
  const common = {
    threadId: room,
    nodeId: null,
    runId: null,
    streaming: false,
    createdAt: now,
    updatedAt: now,
    attachments: [],
    creationSource: "server",
    createdBy: "agent",
    role: "assistant",
  } as const;
  const closedMessages: OrchestrationV2ConversationMessage[] = [
    {
      ...common,
      id: MessageId.make("open"),
      forum: { kind: "open", sequence: 1, author: parent, requestId: "open", roster },
      text: "Which route keeps the bridge open?",
    },
    {
      ...common,
      id: MessageId.make("verdict"),
      forum: {
        kind: "verdict",
        sequence: 2,
        author: ThreadId.make("forum:peer:closed-load:chair"),
        requestId: "verdict",
      },
      text: "#2 · Chair · verdict\n\nTake the west route.",
    },
    {
      ...common,
      id: MessageId.make("approve"),
      createdBy: "user",
      role: "user",
      forum: {
        kind: "approve",
        sequence: 3,
        author: room,
        requestId: "approve",
      },
      text: "#3 · You · approve\n\nVerdict approved.",
    },
  ];
  const closedNoRosterMessages: OrchestrationV2ConversationMessage[] = [
    {
      ...common,
      id: MessageId.make("verdict-only"),
      forum: {
        kind: "verdict",
        sequence: 24,
        author: ThreadId.make("forum:peer:closed-load:chair"),
        requestId: "verdict",
      },
      text: "#24 · Chair · verdict\n\nShip the paged verdict.",
    },
  ];
  const post = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);

  await page.viewport(920, 720);
  const renderPanels = (messages: readonly OrchestrationV2ConversationMessage[]) => (
    <div className="flex flex-col gap-3 bg-background p-4 text-foreground">
      <div data-testid="async-closed-panel">
        <InlineAllHandsPanel
          messages={messages}
          providers={[]}
          canOperate={false}
          onPost={post}
          onStop={stop}
        />
      </div>
      <div data-testid="empty-readonly-panel">
        <InlineAllHandsPanel
          messages={[]}
          providers={[]}
          canOperate={false}
          onPost={post}
          onStop={stop}
        />
      </div>
      <div data-testid="closed-no-roster-panel">
        <InlineAllHandsPanel
          messages={closedNoRosterMessages}
          providers={[]}
          canOperate
          defaultExpanded
          onPost={post}
          onStop={stop}
        />
      </div>
    </div>
  );

  await using screen = await render(renderPanels([]));

  // Pending read-only embedded panel has no hollow header strip and shows compact loading state.
  const emptySection = document.querySelector<HTMLElement>(
    '[data-testid="empty-readonly-panel"] section',
  )!;
  expect(emptySection.querySelector("header")).toBeNull();
  expect(emptySection.querySelector('[data-slot="forum-loading-state"]')?.textContent).toContain(
    "Loading discussion…",
  );

  // Closed embedded panel without roster also omits the empty header strip.
  const closedNoRosterSection = document.querySelector<HTMLElement>(
    '[data-testid="closed-no-roster-panel"] section',
  )!;
  expect(closedNoRosterSection.querySelector("header")).toBeNull();
  await expect.element(screen.getByText("Ship the paged verdict.")).toBeVisible();

  // When closed messages arrive after initial mount, panel auto-collapses without user interaction.
  await screen.rerender(renderPanels(closedMessages));
  const asyncToggle = document.querySelector<HTMLButtonElement>(
    '[data-testid="async-closed-panel"] [data-slot="inline-all-hands"] > div > button',
  )!;
  expect(asyncToggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector('[data-testid="async-closed-panel"] section')).toBeNull();

  // Explicit user expand overrides auto-collapse and survives re-renders.
  await asyncToggle.click();
  expect(asyncToggle.getAttribute("aria-expanded")).toBe("true");
  await expect.element(screen.getByText("Take the west route.")).toBeVisible();
  expect(
    document.querySelector('[data-testid="async-closed-panel"] section header'),
  ).not.toBeNull();
  await screen.rerender(renderPanels(closedMessages));
  expect(asyncToggle.getAttribute("aria-expanded")).toBe("true");

  await screen.unmount();
});

it("shows Telegram-style group chat bubbles, per-participant status strip, and concurrent typing bar", async () => {
  using _css = styles(true);
  const parent = ThreadId.make("parent");
  const room = ThreadId.make("forum:room:telegram");
  const antigravity = ProviderInstanceId.make("antigravity");
  const helium = {
    instanceId: antigravity,
    model: "gemini-helium",
    options: [{ id: "thought_level", value: "high" }],
  };
  const neon = {
    instanceId: antigravity,
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  };
  const team: SwarmTeam = {
    mode: "forum",
    kind: "code",
    pool: [],
    autoSize: false,
    skills: [],
    sources: [],
    evaluation: "none",
    synthesis: false,
    helpers: [
      { id: "h1", role: "Reality check", instructions: "", target: helium },
      { id: "h2", role: "Alternative", instructions: "", target: neon },
      { id: "h3", role: "Downside", instructions: "", target: helium },
      { id: "h4", role: "Next step", instructions: "", target: helium },
    ],
    forum: { chair: neon, evaluator: "decision", autonomous: false, maxPosts: 8 },
  };
  const now = DateTime.makeUnsafe(Date.parse("2026-12-23T02:48:00.000Z"));
  const common = {
    threadId: room,
    nodeId: null,
    runId: null,
    streaming: false,
    createdAt: now,
    updatedAt: now,
    attachments: [],
    creationSource: "server",
    createdBy: "agent",
    role: "assistant",
  } as const;
  const messages: OrchestrationV2ConversationMessage[] = [
    {
      ...common,
      id: MessageId.make("open"),
      forum: {
        kind: "open",
        sequence: 1,
        author: parent,
        requestId: "open",
        roster: team,
        wakes: [
          ThreadId.make("forum:peer:telegram:0"),
          ThreadId.make("forum:peer:telegram:1"),
          ThreadId.make("forum:peer:telegram:2"),
          ThreadId.make("forum:peer:telegram:3"),
        ],
      },
      text: "Create a compilation of harness improvements we postponed, including design references.",
    },
    {
      ...common,
      id: MessageId.make("m2"),
      forum: {
        kind: "finding",
        sequence: 2,
        author: ThreadId.make("forum:peer:telegram:3"),
        requestId: "p2",
        replyTo: 1,
        wakes: [room, ThreadId.make("forum:peer:telegram:4")],
      },
      text: "#2 · Member 4 · Next step · antigravity/gemini-helium · thought_level: high · finding ↪ #1\n\nMember 4 · Next step\n\nCheck release.lock.json before treating report sections as pending.",
    },
    {
      ...common,
      id: MessageId.make("m3"),
      createdBy: "user",
      role: "user",
      forum: {
        kind: "reply",
        sequence: 3,
        author: room,
        requestId: "p3",
        replyTo: 2,
      },
      text: "#3 · You · reply ↪ #2\n\nNice catch — also check the inline typing indicator.",
    },
  ];
  const makePeerShell = (
    id: string,
    overrides: Partial<OrchestrationV2ThreadShell>,
  ): OrchestrationV2ThreadShell => ({
    id: ThreadId.make(id),
    projectId: "proj-1" as OrchestrationV2ThreadShell["projectId"],
    title: "All Hands peer",
    branch: null,
    worktreePath: null,
    providerInstanceId: helium.instanceId,
    modelSelection: helium,
    runtimeMode: "full-access",
    interactionMode: "plan",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(id),
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: "agent",
    creationSource: "server",
    deletedAt: null,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    ...overrides,
  });
  const peerShells: OrchestrationV2ThreadShell[] = [
    makePeerShell("forum:peer:telegram:0", {
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: now,
      itemCount: 2,
    }),
    makePeerShell("forum:peer:telegram:1", {
      status: "running",
      activityRunStatus: "running",
      activityRunStartedAt: now,
      itemCount: 0,
    }),
    makePeerShell("forum:peer:telegram:2", {
      status: "failed",
      lastError: "Provider exited with code 1073807364",
    }),
    makePeerShell("forum:peer:telegram:3", { status: "completed" }),
    makePeerShell("forum:peer:telegram:4", { status: "queued" }),
  ];
  const providers = deriveProviderInstanceEntries([
    {
      instanceId: antigravity,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: "gemini-helium", name: "Gemini Helium", isCustom: false, capabilities: null },
        { slug: "gemini-4-neon", name: "Gemini Neon", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
  ]);

  await page.viewport(920, 820);
  await using screen = await render(
    <div className="min-h-screen bg-background p-4 text-foreground">
      <InlineAllHandsPanel
        roomId={room}
        peerShells={peerShells}
        messages={messages}
        providers={providers}
        canOperate
        onPost={async () => {}}
        onStop={async () => {}}
      />
    </div>,
  );

  // Header reflects concurrent typing + active evaluator immediately.
  const headerToggle = document.querySelector<HTMLButtonElement>(
    '[data-slot="inline-all-hands"] > div > button',
  )!;
  expect(headerToggle.textContent).toContain("2 typing · Evaluating");

  // Status strip exposes each participant's truthful state.
  const strip = document.querySelector('[data-slot="all-hands-participant-strip"]')!;
  expect(strip.querySelectorAll('[data-participant-state="typing"]')).toHaveLength(2);
  expect(strip.querySelectorAll('[data-participant-state="failed"]')).toHaveLength(1);
  expect(strip.querySelectorAll('[data-participant-state="posted"]')).toHaveLength(1);
  expect(strip.querySelectorAll('[data-participant-state="queued"]')).toHaveLength(1);
  expect(strip.querySelectorAll('[data-participant-state="evaluating"]')).toHaveLength(1);

  // Concurrent typing bar names both typing peers, evaluator, and queued chair.
  const typingBar = document.querySelector('[data-slot="all-hands-typing-bar"]')!;
  expect(typingBar.textContent).toContain("Reality check and Alternative are typing…");
  expect(typingBar.textContent).toContain("Gemini Decision 2 evaluating…");
  expect(typingBar.textContent).toContain("1 queued (Chair)");

  // Human reply aligns right; echoed role prefix stripped cleanly inside message bubble.
  expect(document.querySelector('[data-forum-sender="human"]')?.className).toContain("ml-auto");
  await expect
    .element(
      screen
        .getByText("Check release.lock.json before treating report sections as pending.")
        .first(),
    )
    .toBeVisible();

  await page.screenshot({
    path: "D:/__CODING/open-source/forks/t3code/tmp/all-hands-telegram-920-dark.png",
  });
  await screen.unmount();
});

it("shows verdict review actions (Approve, Reject, Retry discussion) without auto-collapsing", async () => {
  using _css = styles(true);
  const parent = ThreadId.make("parent");
  const room = ThreadId.make("forum:room:review");
  const now = DateTime.makeUnsafe(Date.parse("2026-12-23T02:55:00.000Z"));
  const common = {
    threadId: room,
    nodeId: null,
    runId: null,
    streaming: false,
    createdAt: now,
    updatedAt: now,
    attachments: [],
    creationSource: "server",
    createdBy: "agent",
    role: "assistant",
  } as const;
  const messages: OrchestrationV2ConversationMessage[] = [
    {
      ...common,
      id: MessageId.make("open"),
      forum: { kind: "open", sequence: 1, author: parent, requestId: "open", roster },
      text: "Audit which harness improvements remain open.",
    },
    {
      ...common,
      id: MessageId.make("verdict"),
      forum: {
        kind: "verdict",
        sequence: 2,
        author: ThreadId.make("forum:peer:review:1"),
        requestId: "verdict",
        replyTo: 1,
      },
      text: "#2 · Chair · codex/gpt-5.4 · verdict ↪ #1\n\nDecision: Ship read-only compilation.\n\nEvidence: Checked release.lock.json.\n\nDissent: Need deeper check on .codex.\n\nNext action: Review before sending to main thread.\n\nReopen if: User asks for deeper trace.",
    },
  ];
  const onPost = vi.fn(async () => {});
  await page.viewport(920, 760);
  await using screen = await render(
    <div className="min-h-screen bg-background p-4 text-foreground">
      <InlineAllHandsPanel
        roomId={room}
        messages={messages}
        providers={[]}
        canOperate
        onPost={onPost}
        onStop={async () => {}}
      />
    </div>,
  );
  await expect.element(screen.getByText("Review verdict")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reject" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Retry discussion" })).toBeVisible();
  await page.screenshot({
    path: "D:/__CODING/open-source/forks/t3code/tmp/all-hands-verdict-review-920-dark.png",
  });
  await screen.getByRole("button", { name: "Retry discussion" }).click();
  await screen
    .getByRole("textbox", { name: "Focus for deeper discussion" })
    .fill("Dig deeper into logs");
  await screen.getByRole("button", { name: "Reopen" }).click();
  expect(onPost).toHaveBeenCalledWith("/retry Dig deeper into logs");
  await screen.getByRole("button", { name: "Approve" }).click();
  expect(onPost).toHaveBeenCalledWith("/approve");
  await screen.unmount();
});
