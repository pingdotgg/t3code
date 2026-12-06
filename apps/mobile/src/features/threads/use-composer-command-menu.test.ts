import { describe, expect, it, vi } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));

vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: vi.fn(),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));

import type { ModelOption } from "../../lib/modelOptions";
import {
  buildComposerModelItems,
  buildComposerSlashCommandItems,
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
  it.each([false, true])("offers /invite only when invitations are available (%s)", (available) => {
    const items = buildComposerSlashCommandItems({
      query: "invite",
      atMessageStart: true,
      hasThread: true,
      offersGroupInvite: available,
      allowInteractionMode: false,
      selectedProviderStatus: null,
    });
    expect(items.map((item) => item.id)).toEqual(available ? ["cmd:invite"] : []);
  });
  const antigravity = {
    driver: ProviderDriverKind.make("antigravity"),
    showInteractionModeToggle: false,
    slashCommands: [{ name: "plan", description: "Plan with Antigravity" }],
  };

  it.each([false, true])(
    "keeps native /plan with legacy mode enabled=%s",
    (allowInteractionMode) => {
      const items = buildComposerSlashCommandItems({
        query: "pl",
        atMessageStart: true,
        hasThread: true,
        allowInteractionMode,
        selectedProviderStatus: antigravity,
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
          allowInteractionMode,
        }),
      ).toEqual({ text: "/plan ", cursor: 6, interactionMode: null });
    },
  );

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
        allowInteractionMode: true,
        offersFreshSession,
        selectedProviderStatus: claude,
      }).map((item) => item.id);
    expect(build(true)).toEqual(["cmd:clear"]);
    expect(build(false)).toEqual(["pcmd:clear"]);
    expect(build(true, false)).toEqual([]);
  });

  it("still applies the T3 plan command for supported providers", () => {
    const items = buildComposerSlashCommandItems({
      query: "plan",
      atMessageStart: true,
      hasThread: true,
      allowInteractionMode: true,
      selectedProviderStatus: {
        driver: ProviderDriverKind.make("codex"),
        slashCommands: [],
      },
    });
    const item = items[0];
    if (!item) throw new Error("Expected the T3 plan command");
    expect(
      resolveComposerCommandSelection({
        draftMessage: "/plan",
        trigger: { rangeStart: 0, rangeEnd: 5 },
        item,
        allowInteractionMode: true,
      }),
    ).toEqual({ text: "", cursor: 0, interactionMode: "plan" });

    expect(
      resolveComposerCommandSelection({
        draftMessage: "/plan",
        trigger: { rangeStart: 0, rangeEnd: 5 },
        item,
        allowInteractionMode: false,
      }),
    ).toEqual({ text: "/plan ", cursor: 6, interactionMode: null });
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

  it("matches Claude models by their short name", () => {
    const opus = option("claude:claude-opus", {
      label: "Claude flagship",
      shortName: "Opus",
      providerDriver: "claudeAgent",
      providerLabel: "Claude",
    });
    expect(buildComposerModelItems([opus], "opus", [provider("claude")])).toEqual([
      expect.objectContaining({ option: opus }),
    ]);
  });

  it("replaces a model mention with prompt text and places the cursor after it", () => {
    const modelOption = option("codex:gpt-5.4");
    expect(
      resolveComposerCommandSelection({
        draftMessage: "@gpt",
        trigger: { rangeStart: 0, rangeEnd: 4 },
        item: {
          id: `model:${modelOption.key}`,
          type: "model",
          option: modelOption,
          label: modelOption.label,
          description: modelOption.providerLabel,
        },
        allowInteractionMode: true,
      }),
    ).toEqual({ text: "model:codex/gpt-5.4 ", cursor: 20, interactionMode: null });
  });

  it("addresses a group member with its unique handle", () => {
    expect(
      resolveComposerCommandSelection({
        draftMessage: "Ask @as",
        trigger: { rangeStart: 4, rangeEnd: 7 },
        item: {
          id: "group:astra",
          type: "group-member",
          handle: "astra-2",
          label: "@astra-2",
          description: "Astra",
        },
        allowInteractionMode: false,
      }),
    ).toEqual({ text: "Ask @astra-2 ", cursor: 13, interactionMode: null });
  });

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

  it.each([
    ["missing", []],
    ["signed out", [provider("traex", { auth: { status: "unauthenticated" } })]],
  ] as const)("does not suggest a preserved selection whose provider is %s", (_, providers) => {
    expect(buildComposerModelItems([option("traex:gpt-6.1")], "gpt", providers)).toEqual([]);
  });

  it("suggests models from a provider whose health probe only warns", () => {
    const opus = option("claude:claude-opus", {
      label: "Claude Opus",
      providerDriver: "claudeAgent",
      providerLabel: "Claude",
    });
    expect(
      buildComposerModelItems([opus], "opus", [
        provider("claude", { status: "warning", auth: { status: "unknown" } }),
      ]),
    ).toEqual([expect.objectContaining({ option: opus })]);
  });
});
