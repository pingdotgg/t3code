import { describe, expect, it, vi } from "vite-plus/test";
import {
  PluginActionId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type PluginAction,
  type ServerProvider,
} from "@t3tools/contracts";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));

vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  composerContextImportsAtom: undefined,
  setComposerContextImporting: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: vi.fn(),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { readFile: vi.fn() } }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/plugin-actions", () => ({
  usePluginActions: () => [],
  runPluginAction: vi.fn(),
}));

import type { ModelOption } from "../../lib/modelOptions";
import {
  buildComposerModelItems,
  buildComposerSlashCommandItems,
  buildPluginActionSlashItems,
  detectComposerMenuTrigger,
  resolveComposerCommandSelection,
} from "./use-composer-command-menu";

describe("detectComposerMenuTrigger", () => {
  it.each([
    { text: "`see #4 more`", cursor: 7, suppressed: true },
    { text: "see #4 more", cursor: 6, suppressed: false },
    { text: "```c\n#4", cursor: 7, suppressed: true },
  ])("suppresses triggers inside code in $text", ({ text, cursor, suppressed }) => {
    const trigger = detectComposerMenuTrigger(text, cursor);
    expect(trigger === null).toBe(suppressed);
    if (!suppressed) expect(trigger).toMatchObject({ kind: "pull-request", query: "4" });
  });
});

describe("mobile slash commands", () => {
  it("keeps a provider's native /plan", () => {
    const items = buildComposerSlashCommandItems({
      query: "pl",
      atMessageStart: true,
      hasThread: true,
      selectedProviderStatus: {
        driver: ProviderDriverKind.make("antigravity"),
        slashCommands: [{ name: "plan", description: "Plan with Antigravity" }],
      },
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("provider-slash-command");
    const item = items[0];
    if (!item) throw new Error("Expected the native plan command");
    expect(
      resolveComposerCommandSelection({
        draftMessage: "/pl",
        trigger: { rangeStart: 0, rangeEnd: 3 },
        item,
      }),
    ).toEqual({ text: "/plan ", cursor: 6 });
  });

  it("offers T3's /clear in place of the provider's, only at the message start", () => {
    const claude = {
      driver: ProviderDriverKind.make("claudeAgent"),
      slashCommands: [{ name: "clear", description: "Clear conversation history" }],
    };
    const build = (offersFreshSession: boolean, atMessageStart = true) =>
      buildComposerSlashCommandItems({
        query: "cle",
        atMessageStart,
        hasThread: true,
        offersFreshSession,
        selectedProviderStatus: claude,
      }).map((item) => item.id);
    expect(build(true)).toEqual(["cmd:clear"]);
    expect(build(false)).toEqual(["pcmd:clear"]);
    expect(build(true, false)).toEqual([]);
  });
});

describe("mobile model mentions", () => {
  const provider = (
    instanceId: string,
    overrides: Partial<ServerProvider> = {},
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  });
  const option = (key: string, overrides: Partial<ModelOption> = {}): ModelOption => {
    const [instanceId = "", model = ""] = key.split(":");
    return {
      key,
      slug: model,
      label: "GPT-6.1",
      subtitle: "",
      providerKey: instanceId,
      providerLabel: "Traex",
      providerDriver: "codex",
      isDefault: false,
      isLegacy: false,
      capabilities: null,
      selection: { instanceId: ProviderInstanceId.make(instanceId), model },
      ...overrides,
    };
  };

  it("offers current, visible models labelled with their provider", () => {
    const items = buildComposerModelItems(
      [
        option("traex:gpt-6.1"),
        option("opencode:traex/gpt-6.1", {
          subtitle: "Traex",
          providerLabel: "OpenCode",
          providerDriver: "opencode",
        }),
        option("hidden:gpt-6.1", { isHidden: true }),
        option("gone:gpt-6.1", { isUnavailable: true }),
        option("old:gpt-5", { label: "GPT-5", isLegacy: true }),
      ],
      "gpt",
      ["traex", "opencode", "hidden", "gone", "old"].map((id) => provider(id)),
    );
    expect(items.map((item) => [item.id, item.description]).toSorted()).toEqual([
      ["model:opencode:traex/gpt-6.1", "OpenCode · Traex"],
      ["model:traex:gpt-6.1", "Traex"],
    ]);
  });

  it("finds a catalog slug even when the saved selection uses its default alias", () => {
    const instanceId = ProviderInstanceId.make("opencode");
    const slug = "moonshotai/kimi-k2.5";
    const saved = option(`opencode:${slug}`, {
      label: "Kimi K2.5",
      selection: { instanceId, model: "default" },
    });
    const items = buildComposerModelItems([saved], slug, [provider(instanceId)]);

    expect(items.map((item) => item.id)).toEqual([`model:${saved.key}`]);
  });

  it.each([
    ["missing", []],
    ["signed out", [provider("traex", { auth: { status: "unauthenticated" } })]],
  ] as const)("does not suggest a preserved selection whose provider is %s", (_, providers) => {
    expect(buildComposerModelItems([option("traex:gpt-6.1")], "gpt", providers)).toEqual([]);
  });
});
describe("mobile plugin action slash entries", () => {
  const action = (name: string, title: string, target: PluginAction["target"]) =>
    ({
      id: PluginActionId.make(`installation-1:1:${name}`),
      pluginId: "acme.deploy",
      pluginName: "Deploy",
      name,
      title,
      target,
      placements: ["composer-slash"],
    }) satisfies PluginAction;
  const actions = [
    action("deploy", "Deploy this branch", "thread"),
    action("open-dashboard", "Open dashboard", "project"),
  ];
  const threadId = ThreadId.make("thread-1");
  const projectId = ProjectId.make("project-1");

  it("match by name or title and run on the thread they were picked on", () => {
    expect(
      buildPluginActionSlashItems(actions, "branch", { threadId, projectId }).map((item) =>
        item.type === "plugin-action" ? [item.label, item.target] : null,
      ),
    ).toEqual([["/deploy", { _tag: "thread", threadId }]]);
    expect(
      buildPluginActionSlashItems(actions, "dash", { threadId, projectId }).map(
        (item) => item.label,
      ),
    ).toEqual(["/open-dashboard"]);
  });

  it("leave out actions whose target the composer cannot supply", () => {
    expect(
      buildPluginActionSlashItems(actions, "", { threadId: null, projectId }).map(
        (item) => item.label,
      ),
    ).toEqual(["/open-dashboard"]);
  });
});
