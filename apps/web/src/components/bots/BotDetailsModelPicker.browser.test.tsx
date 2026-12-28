import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  BotError,
  DEFAULT_BOT_ACCESS,
  type Bot,
  type BotMutationResult,
  type BotUpsertInput,
} from "@t3tools/contracts/bots";
import { BotId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { BotDetailsModelPickerView } from "./BotDetailsModelPicker";

const environmentId = EnvironmentId.make("environment-local");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const haiku: ModelSelection = { instanceId: claude, model: "claude-haiku-4-5" };
const opus: ModelSelection = { instanceId: claude, model: "claude-opus-4-6" };
const gpt5: ModelSelection = { instanceId: codex, model: "gpt-5" };

const testProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: claude,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    supportsBotToolPolicy: true,
    models: [
      { slug: "claude-haiku-4-5", name: "Claude Haiku 4.5", isCustom: false, capabilities: {} },
      { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: {} },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: codex,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    supportsBotToolPolicy: false,
    models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  },
];

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: BotId.make("bot:1"),
    name: "Scout",
    kind: "personal",
    avatar: "pip",
    avatarColor: "honey",
    avatarCharacter: "sprout-2",
    owner: "owner@example.com",
    instructions: "Help the user.",
    rulesRev: 2,
    modelSelection: haiku,
    fallbackModelSelections: [gpt5],
    runtimeMode: "full-access",
    projectId: ProjectId.make("project-1"),
    workspaceStrategy: { type: "existing_worktree", worktreePath: "/tmp/bots/scout" },
    brainPath: "/tmp/bots/scout",
    toolPolicy: {
      mcpServers: ["linear"],
      allow: ["Read"],
      deny: ["Bash"],
      ownerGateway: { inherit: true, exclude: [], shareWithOthers: false },
    },
    access: DEFAULT_BOT_ACCESS,
    wake: { mentions: true, directMessages: true, routines: true },
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

type UpsertArgs = { readonly environmentId: EnvironmentId; readonly input: BotUpsertInput };
type ThreadModelArgs = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly threadId: ThreadId; readonly modelSelection: ModelSelection };
};

function setup() {
  const upsertBot =
    vi.fn<(args: UpsertArgs) => Promise<AtomCommandResult<BotMutationResult, unknown>>>();
  const setThreadModel =
    vi.fn<(args: ThreadModelArgs) => Promise<AtomCommandResult<unknown, unknown>>>();
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  return { upsertBot, setThreadModel };
}

function Harness({
  initialBot,
  upsertBot,
  setThreadModel,
  activeThreadId = ThreadId.make("thread-1"),
  activeThreadModelSelection = haiku,
  canOperate = true,
}: {
  readonly initialBot: Bot;
  readonly upsertBot: (args: UpsertArgs) => Promise<AtomCommandResult<BotMutationResult, unknown>>;
  readonly setThreadModel: (args: ThreadModelArgs) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly activeThreadId?: ThreadId | null;
  readonly activeThreadModelSelection?: ModelSelection | null;
  readonly canOperate?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const activeThreadRef =
    activeThreadId === null ? null : scopeThreadRef(environmentId, activeThreadId);
  return (
    <AppAtomRegistryProvider>
      <BotDetailsModelPickerView
        environmentId={environmentId}
        bot={initialBot}
        activeThreadRef={activeThreadRef}
        activeThreadModelSelection={activeThreadModelSelection}
        canOperate={canOperate}
        settings={DEFAULT_UNIFIED_SETTINGS}
        providers={testProviders}
        upsertBot={upsertBot}
        setThreadModelSelection={setThreadModel}
        onError={setError}
      />
      {error ? <p role="alert">{error}</p> : null}
    </AppAtomRegistryProvider>
  );
}

describe("BotDetailsModelPicker", () => {
  it("persists a same-provider pick, preserves unrelated settings, and syncs the active thread", async () => {
    const { upsertBot, setThreadModel } = setup();
    const bot = makeBot();
    upsertBot.mockResolvedValue(AsyncResult.success({ bot: { ...bot, modelSelection: opus } }));
    setThreadModel.mockResolvedValue(AsyncResult.success(undefined));

    await using _screen = await render(
      <Harness initialBot={bot} upsertBot={upsertBot} setThreadModel={setThreadModel} />,
    );
    const trigger = page.getByRole("button", { name: /Claude Haiku 4\.5/ });
    await expect.element(trigger).toBeVisible();
    await trigger.click();
    await page.getByRole("option", { name: /Claude Opus 4\.6/ }).click();

    await vi.waitFor(() => expect(upsertBot).toHaveBeenCalledTimes(1));
    expect(upsertBot).toHaveBeenCalledWith({
      environmentId,
      input: {
        id: bot.id,
        name: bot.name,
        kind: bot.kind,
        avatar: bot.avatar,
        instructions: bot.instructions,
        modelSelection: opus,
        runtimeMode: bot.runtimeMode,
        projectId: bot.projectId,
        workspaceStrategy: bot.workspaceStrategy,
        toolPolicy: bot.toolPolicy,
        wake: bot.wake,
        enabled: bot.enabled,
      },
    });
    const firstCall = upsertBot.mock.calls[0]?.[0];
    expect(firstCall).toBeDefined();
    const sentInput = firstCall!.input;
    expect("fallbackModelSelections" in sentInput).toBe(false);
    expect("avatarColor" in sentInput).toBe(false);
    expect("avatarCharacter" in sentInput).toBe(false);
    expect("gateway" in sentInput).toBe(false);
    expect("access" in sentInput).toBe(false);

    await vi.waitFor(() => expect(setThreadModel).toHaveBeenCalledTimes(1));
    expect(setThreadModel).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: ThreadId.make("thread-1"), modelSelection: opus },
    });
    const threadKey = scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make("thread-1")));
    expect(
      useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.modelSelectionExplicit,
    ).toBeUndefined();
  });

  it("persists a cross-provider pick and stages it in the active thread draft for the next turn", async () => {
    const { upsertBot, setThreadModel } = setup();
    const bot = makeBot();
    upsertBot.mockResolvedValue(AsyncResult.success({ bot: { ...bot, modelSelection: gpt5 } }));

    await using _screen = await render(
      <Harness initialBot={bot} upsertBot={upsertBot} setThreadModel={setThreadModel} />,
    );
    await page.getByRole("button", { name: /Claude Haiku 4\.5/ }).click();
    await page.getByRole("button", { name: "Codex", exact: true }).click();
    await page.getByRole("option", { name: /GPT-5/ }).click();

    await vi.waitFor(() => expect(upsertBot).toHaveBeenCalledTimes(1));
    expect(setThreadModel).not.toHaveBeenCalled();
    const threadKey = scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make("thread-1")));
    const draft = useComposerDraftStore.getState().draftsByThreadKey[threadKey];
    expect(draft?.modelSelectionExplicit).toBe(true);
    expect(draft?.activeProvider).toBe(codex);
    expect(draft?.modelSelectionByProvider[codex]).toEqual(gpt5);
  });

  it("disables providers that cannot enforce tool permissions for team bots", async () => {
    const { upsertBot, setThreadModel } = setup();
    const bot = makeBot({ kind: "team" });

    await using _screen = await render(
      <Harness initialBot={bot} upsertBot={upsertBot} setThreadModel={setThreadModel} />,
    );
    await page.getByRole("button", { name: /Claude Haiku 4\.5/ }).click();
    const disabledRail = page.getByRole("button", {
      name: "This provider cannot enforce bot tool permissions.",
    });
    await expect.element(disabledRail).toBeDisabled();
  });

  it("reverts the shown model and surfaces the error when saving fails", async () => {
    const { upsertBot, setThreadModel } = setup();
    const bot = makeBot();
    upsertBot.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(new BotError({ reason: "invalid", message: "Provider unavailable." })),
      ),
    );

    await using _screen = await render(
      <Harness initialBot={bot} upsertBot={upsertBot} setThreadModel={setThreadModel} />,
    );
    await page.getByRole("button", { name: /Claude Haiku 4\.5/ }).click();
    await page.getByRole("option", { name: /Claude Opus 4\.6/ }).click();

    await expect.element(page.getByRole("alert")).toHaveTextContent("Provider unavailable.");
    await expect.element(page.getByRole("button", { name: /Claude Haiku 4\.5/ })).toBeVisible();
    expect(setThreadModel).not.toHaveBeenCalled();
    const threadKey = scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make("thread-1")));
    expect(useComposerDraftStore.getState().draftsByThreadKey[threadKey]).toBeUndefined();
  });
});
