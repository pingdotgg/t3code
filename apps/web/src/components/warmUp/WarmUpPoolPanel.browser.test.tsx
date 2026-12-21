import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  WARM_UP_DEFAULT_PROMPT,
  WarmUpEntryId,
  type ServerProvider,
  type WarmUpEntry,
  type WarmUpSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { render } from "../../../test/render";
import { WarmUpPoolView, type WarmUpPoolActions } from "./WarmUpPoolPanel";

const ENV_ID = EnvironmentId.make("env-1");
const CODEX_ID = ProviderInstanceId.make("codex");
const CODEX_WORK_ID = ProviderInstanceId.make("codex_work");
const FX_ID = ProviderInstanceId.make("fx");
const ANTIGRAVITY_ID = ProviderInstanceId.make("antigravity");

const CODEX_SMALL_MODEL =
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("codex")]!;

const SAMPLE_PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    instanceId: CODEX_ID,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex Personal",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-21T00:00:00.000Z",
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isDefault: true, isCustom: false, capabilities: null },
      { slug: CODEX_SMALL_MODEL, name: CODEX_SMALL_MODEL, isCustom: false, capabilities: null },
    ],
    skills: [],
    slashCommands: [],
  },
  {
    instanceId: CODEX_WORK_ID,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex Work",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-21T00:00:00.000Z",
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isDefault: true, isCustom: false, capabilities: null },
    ],
    skills: [],
    slashCommands: [],
  },
  {
    instanceId: FX_ID,
    driver: ProviderDriverKind.make("fx"),
    displayName: "fx",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-21T00:00:00.000Z",
    models: [{ slug: "fx-default", name: "FX Default", isCustom: false, capabilities: null }],
    skills: [],
    slashCommands: [],
  },
  {
    instanceId: ANTIGRAVITY_ID,
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    supportsTextGeneration: false,
    checkedAt: "2026-12-21T00:00:00.000Z",
    models: [
      {
        slug: "antigravity-default",
        name: "Default",
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
    ],
    skills: [],
    slashCommands: [],
  },
];

const SAMPLE_SETTINGS = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [CODEX_ID]: { driver: ProviderDriverKind.make("codex"), enabled: true },
    [CODEX_WORK_ID]: { driver: ProviderDriverKind.make("codex"), enabled: true },
    [FX_ID]: { driver: ProviderDriverKind.make("fx"), enabled: true },
    [ANTIGRAVITY_ID]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
  },
};

const PROVIDER_ENTRIES = providerInstanceEntriesFor(SAMPLE_PROVIDERS, SAMPLE_SETTINGS, null);

function makeEntry(overrides: Partial<WarmUpEntry> & Pick<WarmUpEntry, "entryId">): WarmUpEntry {
  return {
    instanceId: CODEX_ID,
    model: CODEX_SMALL_MODEL,
    selected: true,
    warmOnStart: false,
    warmEvery5h: false,
    sortOrder: 0,
    lastRunAt: null,
    lastSuccessAt: null,
    lastStatus: "idle",
    lastError: null,
    nextRunAt: null,
    consecutiveFailures: 0,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

function makeSnapshot(
  entries: ReadonlyArray<WarmUpEntry>,
  prompt = WARM_UP_DEFAULT_PROMPT,
): WarmUpSnapshot {
  return {
    config: {
      prompt,
      updatedAt: "2026-12-21T00:00:00.000Z",
    },
    entries,
  };
}

function makeActions(): {
  readonly actions: WarmUpPoolActions;
  readonly setPrompt: ReturnType<typeof vi.fn>;
  readonly upsertEntry: ReturnType<typeof vi.fn>;
  readonly deleteEntry: ReturnType<typeof vi.fn>;
  readonly setAllSelected: ReturnType<typeof vi.fn>;
  readonly runNow: ReturnType<typeof vi.fn>;
} {
  const ok = Promise.resolve({ _tag: "Success" as const });
  const setPrompt = vi.fn(() => ok);
  const upsertEntry = vi.fn(() => ok);
  const deleteEntry = vi.fn(() => ok);
  const setAllSelected = vi.fn(() => ok);
  const runNow = vi.fn(() => ok);
  return {
    actions: { setPrompt, upsertEntry, deleteEntry, setAllSelected, runNow },
    setPrompt,
    upsertEntry,
    deleteEntry,
    setAllSelected,
    runNow,
  };
}

function renderView(
  snapshot: WarmUpSnapshot,
  actions: WarmUpPoolActions,
  options: {
    readonly variant?: "full" | "compact";
    readonly canOperate?: boolean;
    readonly readDenied?: boolean;
  } = {},
) {
  return (
    <WarmUpPoolView
      variant={options.variant ?? "full"}
      environmentId={ENV_ID}
      environmentLabel="Workstation"
      isConnected
      readDenied={options.readDenied ?? false}
      canOperate={options.canOperate ?? true}
      snapshot={snapshot}
      error={null}
      isPending={false}
      onRetry={() => {}}
      providerEntries={PROVIDER_ENTRIES}
      actions={actions}
    />
  );
}

describe("WarmUpPoolPanel", () => {
  it("pre-selects the default/lowest model via upsertEntry when adding an account", async () => {
    const mock = makeActions();
    await using screen = await render(renderView(makeSnapshot([]), mock.actions));

    await userEvent.click(screen.getByRole("button", { name: "Add provider account" }));
    await page.getByRole("menuitem", { name: "Codex Personal" }).click();

    await vi.waitFor(() =>
      expect(mock.upsertEntry).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          instanceId: CODEX_ID,
          model: CODEX_SMALL_MODEL,
        },
      }),
    );

    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "Add provider account" });
    await expect.element(trigger).toBeEnabled();
    await userEvent.click(trigger);
    await expect.element(page.getByRole("menu")).toBeVisible();
    await page.getByRole("menuitem", { name: "Codex Work" }).click();

    await vi.waitFor(() =>
      expect(mock.upsertEntry).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: {
          instanceId: CODEX_WORK_ID,
          model: "gpt-5.4",
        },
      }),
    );
  });

  it("saves an updated prompt via setPrompt and preserves draft edits across live updates", async () => {
    const entry = makeEntry({ entryId: WarmUpEntryId.make("warmup:1") });
    const mock = makeActions();
    await using screen = await render(renderView(makeSnapshot([entry], "ping"), mock.actions));

    const input = screen.getByRole("textbox", { name: "Warm-up prompt" });
    await expect.element(input).toHaveValue("ping");

    await userEvent.fill(input, "hello");

    await screen.rerender(
      renderView(
        makeSnapshot(
          [{ ...entry, lastStatus: "succeeded", lastRunAt: "2026-12-21T01:00:00.000Z" }],
          "ping",
        ),
        mock.actions,
      ),
    );
    await expect.element(input).toHaveValue("hello");

    await screen.getByRole("button", { name: "Save" }).click();

    await vi.waitFor(() =>
      expect(mock.setPrompt).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { prompt: "hello" },
      }),
    );
  });

  it("toggles selections via Select all and Deselect all", async () => {
    const entry1 = makeEntry({ entryId: WarmUpEntryId.make("warmup:1"), selected: false });
    const entry2 = makeEntry({
      entryId: WarmUpEntryId.make("warmup:2"),
      instanceId: CODEX_WORK_ID,
      model: "gpt-5.4",
      selected: true,
    });
    const mock = makeActions();
    await using screen = await render(renderView(makeSnapshot([entry1, entry2]), mock.actions));

    await screen.getByRole("button", { name: "Select all" }).click();
    await vi.waitFor(() =>
      expect(mock.setAllSelected).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { selected: true },
      }),
    );

    await screen.getByRole("button", { name: "Deselect all" }).click();
    await vi.waitFor(() =>
      expect(mock.setAllSelected).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { selected: false },
      }),
    );
  });

  it("dispatches runNow for checked eligible rows and disables Send now when prompt is empty or zero eligible rows checked", async () => {
    const entry1 = makeEntry({ entryId: WarmUpEntryId.make("warmup:1"), selected: true });
    const entry2 = makeEntry({
      entryId: WarmUpEntryId.make("warmup:2"),
      instanceId: CODEX_WORK_ID,
      model: "gpt-5.4",
      selected: false,
    });
    const mock = makeActions();
    await using screen = await render(
      renderView(makeSnapshot([entry1, entry2], "ping"), mock.actions),
    );

    const sendButton = screen.getByRole("button", { name: "Send now" });
    await expect.element(sendButton).toBeEnabled();
    await sendButton.click();

    await vi.waitFor(() =>
      expect(mock.runNow).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { entryIds: [entry1.entryId] },
      }),
    );

    const input = screen.getByRole("textbox", { name: "Warm-up prompt" });
    await userEvent.clear(input);
    await expect.element(sendButton).toBeDisabled();

    await userEvent.fill(input, "ping");
    await expect.element(sendButton).toBeEnabled();

    await screen.rerender(
      renderView(makeSnapshot([{ ...entry1, selected: false }, entry2], "ping"), mock.actions),
    );
    await expect.element(sendButton).toBeDisabled();
  });

  it("displays unsupportedReason and disables selection and sending for unsupported rows", async () => {
    const fxEntry = makeEntry({
      entryId: WarmUpEntryId.make("warmup:fx"),
      instanceId: FX_ID,
      model: "fx-default",
      selected: true,
      unsupportedReason: "This provider does not support one-shot warm-up requests.",
    });
    const agEntry = makeEntry({
      entryId: WarmUpEntryId.make("warmup:ag"),
      instanceId: ANTIGRAVITY_ID,
      model: "antigravity-default",
      selected: true,
      unsupportedReason: "Antigravity one-shot text generation is unavailable for this account.",
    });
    const mock = makeActions();
    await using screen = await render(renderView(makeSnapshot([fxEntry, agEntry]), mock.actions));

    await expect
      .element(page.getByText("This provider does not support one-shot warm-up requests."))
      .toBeVisible();
    await expect
      .element(
        page.getByText("Antigravity one-shot text generation is unavailable for this account."),
      )
      .toBeVisible();

    await expect.element(screen.getByRole("button", { name: "Select all" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Deselect all" })).toBeDisabled();
    await expect.element(screen.getByRole("checkbox", { name: "Select fx" })).toBeDisabled();
    await expect
      .element(screen.getByRole("checkbox", { name: "Select Antigravity" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Send now" })).toBeDisabled();
  });

  it("disables all mutation controls in read-only sessions without AuthOrchestrationOperateScope", async () => {
    const entry = makeEntry({ entryId: WarmUpEntryId.make("warmup:1"), selected: true });
    const mock = makeActions();
    await using screen = await render(
      renderView(makeSnapshot([entry]), mock.actions, { canOperate: false }),
    );

    await expect
      .element(
        page.getByText(
          "Read-only session: editing the warm-up pool or sending requests is disabled.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: "Warm-up prompt" })).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Add provider account" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Select all" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Deselect all" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Send now" })).toBeDisabled();
    await expect
      .element(screen.getByRole("checkbox", { name: "Select Codex Personal" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("switch", { name: "Warm Codex Personal on daemon start" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("switch", { name: "Warm Codex Personal every 5 hours" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Remove Codex Personal" }))
      .toBeDisabled();
  });

  it("renders compact variant with controls, friendly model label, status, and link to Settings -> Warm-up", async () => {
    const failedEntry = makeEntry({
      entryId: WarmUpEntryId.make("warmup:1"),
      instanceId: CODEX_WORK_ID,
      model: "gpt-5.4",
      selected: true,
      lastStatus: "failed",
      lastError: "Token expired",
      lastRunAt: "2026-12-21T01:00:00.000Z",
    });
    const mock = makeActions();
    await using screen = await render(
      renderView(makeSnapshot([failedEntry], "ping"), mock.actions, { variant: "compact" }),
    );

    await expect.element(screen.getByText("Warm-up pool")).toBeVisible();
    await expect.element(screen.getByText("GPT-5.4")).toBeVisible();
    await expect.element(screen.getByText("gpt-5.4")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Failed")).toBeVisible();
    await expect.element(screen.getByText("Token expired")).toBeVisible();
    const settingsLink = screen.getByRole("link", { name: /Settings/ });
    await expect
      .element(settingsLink)
      .toHaveAttribute("href", `/settings/warm-up?machine=${ENV_ID}`);

    await screen.getByRole("button", { name: "Hide accounts" }).click();
    await expect.element(screen.getByText("GPT-5.4")).not.toBeInTheDocument();
    await expect.element(screen.getByText("1/1 selected")).toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: "Warm-up prompt" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Select all" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Deselect all" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Send now" })).toBeVisible();

    await screen.getByRole("button", { name: "Show accounts" }).click();
    await expect.element(screen.getByText("GPT-5.4")).toBeVisible();
  });
});
