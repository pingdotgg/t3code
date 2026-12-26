import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { CONTEXT_ROTATION_SUMMARY_PROMPT } from "~/lib/contextRotation";
import { getRouter } from "~/router";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  dispatchedCommands,
  answerRpc,
  publishSettingsPatch,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const insertText = (text: string) => cdp().send("Input.insertText", { text });

function makeHighContextThread(
  name: string,
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  model: string,
): FakeThread {
  const baseThread = threadWithHistory(name, 1, { instanceId, model });
  return {
    ...baseThread,
    providerThreads: [
      {
        id: ProviderThreadId.make(`${name}-provider-thread`),
        driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: baseThread.id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        contextUsage: {
          usedTokens: 206_000,
          maxTokens: 200_000,
        },
        nativeMetadata: null,
        goal: null,
        createdAt: AT,
        updatedAt: AT,
      },
    ],
  };
}

describe("ComposerContextRotation (Chromium)", () => {
  it("uses one environment ceiling for automatic compaction and the thread warning", async () => {
    const thread = makeHighContextThread(
      "context-policy",
      ProviderDriverKind.make("codex"),
      ProviderInstanceId.make("codex"),
      "gpt-5.4",
    );
    using _environment = installFakeEnvironment([thread], {
      settings: { efficientContextLimitTokens: 280_000, autoCompactAtEfficientContext: true },
    });
    const save = vi.fn(({ patch }: { patch: ServerSettingsPatch }) =>
      Effect.sync(() => publishSettingsPatch(patch)),
    );
    using _save = answerRpc(WS_METHODS.serverUpdateSettings, save);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1280, 900);
    const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/threads"] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const field = page.getByRole("textbox", { name: "Efficient context limit" });
    const toggle = page.getByRole("switch", {
      name: "Auto-compact at the efficient context limit",
    });
    await expect.element(field).toHaveValue("280k");
    await expect.element(toggle).toBeChecked();
    const section = field.element().closest("section")!;
    section.scrollIntoView({ block: "center" });
    await page.screenshot({
      path: "../../../../../tmp/efficient-context-wide.png",
      element: section,
    });
    await toggle.click();
    await expect.element(toggle).not.toBeChecked();
    await userEvent.fill(field, "19k");
    await userEvent.keyboard("{Enter}");
    await expect.element(field).toHaveAttribute("aria-invalid", "true");
    await userEvent.fill(field, "");
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toBeDisabled();
    await userEvent.fill(field, "200k");
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toBeEnabled();
    await page.viewport(420, 850);
    await page.screenshot({
      path: "../../../../../tmp/efficient-context-narrow.png",
      element: section,
    });
    await vi.waitFor(() =>
      expect(save.mock.calls.map(([input]) => input.patch)).toEqual([
        { autoCompactAtEfficientContext: false },
        { efficientContextLimitTokens: null },
        { efficientContextLimitTokens: 200_000 },
      ]),
    );
    await page.viewport(1280, 900);
    await router.navigate({ href: `/${ENVIRONMENT_ID}/${thread.id}` });
    await expect.element(page.getByText("Context reached 206k / 200k")).toBeVisible();
    expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  });

  it("immediately dispatches /compact once without touching unsent draft and blocks repeat clicks while in flight", async () => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const thread = makeHighContextThread(
      "rotation-claude",
      ProviderDriverKind.make("claudeAgent"),
      claudeInstanceId,
      "claude-opus-4-6",
    );
    using _environment = installFakeEnvironment([thread], {
      providers: [CLAUDE_PROVIDER],
      settings: { efficientContextLimitTokens: 180_000 },
      acceptCommands: true,
      holdCommand: (command) => command.type === "message.dispatch",
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      router: false,
    });

    await expect.element(page.getByText("Context reached 206k / 180k")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Fresh session" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Dismiss context rotation notice" }))
      .toBeVisible();

    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await insertText("Keep this unsent draft");
    await expect.element(editor).toHaveTextContent("Keep this unsent draft");

    const summarizeButton = page.getByRole("button", { name: "Summarize decisions" });
    await expect.element(summarizeButton).toBeEnabled();
    await userEvent.click(summarizeButton);

    const sends = () =>
      dispatchedCommands().filter((command) => command.type === "message.dispatch");
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({
      type: "message.dispatch",
      threadId: thread.id,
      text: "/compact",
    });

    await vi.waitFor(() => {
      expect(editor.element().textContent).toBe("Keep this unsent draft");
      expect(editor.element().contains(document.activeElement)).toBe(false);
    });

    const compactingButton = page.getByRole("button", { name: /Compacting/ });
    await expect.element(compactingButton).toBeDisabled();
    const buttonElement = compactingButton.element() as HTMLButtonElement;
    buttonElement.click();
    buttonElement.click();

    await Promise.resolve();
    expect(sends()).toHaveLength(1);
    expect(editor.element().textContent).toBe("Keep this unsent draft");
  });

  it("falls back to immediate CONTEXT_ROTATION_SUMMARY_PROMPT when compaction is unavailable without touching unsent draft", async () => {
    const codexInstanceId = ProviderInstanceId.make("codex");
    const thread = makeHighContextThread(
      "rotation-codex",
      ProviderDriverKind.make("codex"),
      codexInstanceId,
      "gpt-5.4",
    );
    using _environment = installFakeEnvironment([thread], {
      providers: [CODEX_PROVIDER],
      settings: { efficientContextLimitTokens: 180_000 },
      acceptCommands: true,
      holdCommand: (command) => command.type === "message.dispatch",
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      router: false,
    });

    await expect.element(page.getByText("Context reached 206k / 180k")).toBeVisible();

    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await insertText("Preserve codex draft");
    await expect.element(editor).toHaveTextContent("Preserve codex draft");

    const summarizeButton = page.getByRole("button", { name: "Summarize decisions" });
    await expect.element(summarizeButton).toBeEnabled();
    await userEvent.click(summarizeButton);

    const sends = () =>
      dispatchedCommands().filter((command) => command.type === "message.dispatch");
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({
      type: "message.dispatch",
      threadId: thread.id,
      text: CONTEXT_ROTATION_SUMMARY_PROMPT,
    });

    await vi.waitFor(() => {
      expect(editor.element().textContent).toBe("Preserve codex draft");
      expect(editor.element().contains(document.activeElement)).toBe(false);
    });

    await expect.element(summarizeButton).toBeDisabled();
    const buttonElement = summarizeButton.element() as HTMLButtonElement;
    buttonElement.click();
    buttonElement.click();

    await Promise.resolve();
    expect(sends()).toHaveLength(1);
    expect(editor.element().textContent).toBe("Preserve codex draft");
  });
});
