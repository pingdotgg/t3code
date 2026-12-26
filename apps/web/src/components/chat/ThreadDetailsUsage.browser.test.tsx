import { StrictMode } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { useAtomSet } from "@effect/atom-react";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { TooltipProvider } from "../ui/tooltip";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

const policy = vi.hoisted(() => ({ writable: true, reject: false, save: vi.fn() }));
const initialConfig = {
  settings: { ...DEFAULT_SERVER_SETTINGS, efficientContextLimitTokens: 180_000 as number | null },
};
let config = Atom.make(initialConfig);
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
  };
});
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => policy.writable,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdateEnvironmentSettings: (environmentId) => {
    const set = useAtomSet(config);
    return (patch: ServerSettingsPatch, options) => {
      policy.save(environmentId, patch);
      if (policy.reject) return options?.onFailed?.();
      set((current) => ({ settings: applyServerSettingsPatch(current.settings, patch) }));
      options?.onSaved?.();
    };
  },
}));

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-efficient-context"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup() {
  config = Atom.make(initialConfig);
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  policy.writable = true;
  policy.reject = false;
  policy.save.mockClear();
  const anchor = document.createElement("div");
  document.body.append(anchor);
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      anchor.remove();
      useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
    },
  };
}

function PopoverHarness({ fixture }: { readonly fixture: ReturnType<typeof setup> }) {
  return (
    <StrictMode>
      <TooltipProvider>
        <ChatCanvasContext
          value={{
            container,
            lane: { padding: 48, minChatWidth: 640 },
            layout: resolveChatCanvasLayout({ container, preview: null }),
            previewKey: null,
            measureDetailsCard: () => {},
            detailsCardTopInset: 0,
            preferredDetailsCard: placement,
            detailsCardPlacement: null,
          }}
        >
          <ThreadDetailsCard
            threadRef={threadRef}
            anchor={fixture.anchor}
            handle={fixture.handle}
            contentKey="context"
          >
            {() => (
              <ThreadDetailsContext
                environmentId={threadRef.environmentId}
                usage={{
                  usedTokens: 113_000,
                  maxTokens: 1_000_000,
                  remainingTokens: 887_000,
                  usedPercentage: 11.3,
                  remainingPercentage: 88.7,
                  autoCompactThreshold: 670_000,
                  updatedAt: "2026-12-09T00:00:00.000Z",
                }}
              />
            )}
          </ThreadDetailsCard>
        </ChatCanvasContext>
      </TooltipProvider>
    </StrictMode>
  );
}

describe("ThreadDetailsContext efficient limit inline editor", () => {
  it("writes the limit to the thread's environment and displays the acknowledged value", async () => {
    using fixture = setup();
    await using _screen = await act(async () => render(<PopoverHarness fixture={fixture} />));

    const editButton = page.getByRole("button", { name: "Edit efficient context limit (180k)" });
    await expect.element(editButton).toBeVisible();
    await editButton.click();

    const input = page.getByRole("textbox", { name: "Efficient context limit" });
    await expect.element(input).toBeVisible();
    await expect.element(input).toHaveFocus();

    await userEvent.fill(input, "200k");
    await userEvent.keyboard("{Enter}");

    const updatedButton = page.getByRole("button", {
      name: "Edit efficient context limit (200k)",
    });
    await expect.element(updatedButton).toBeVisible();
    expect(policy.save).toHaveBeenCalledExactlyOnceWith(threadRef.environmentId, {
      efficientContextLimitTokens: 200_000,
    });
  });

  it("keeps the last saved value on failure", async () => {
    using fixture = setup();
    policy.reject = true;
    await using _screen = await render(<PopoverHarness fixture={fixture} />);
    const button = page.getByRole("button", { name: "Edit efficient context limit (180k)" });
    await button.click();
    await userEvent.fill(page.getByRole("textbox", { name: "Efficient context limit" }), "200k");
    await userEvent.keyboard("{Enter}");
    await expect.element(button).toBeVisible();
    expect(policy.save).toHaveBeenCalledTimes(1);
  });

  it("blocks inline and row edits without settings write permission", async () => {
    using fixture = setup();
    policy.writable = false;
    await using _screen = await render(<PopoverHarness fixture={fixture} />);
    const button = page.getByRole("button", { name: "Edit efficient context limit (180k)" });
    await expect.element(button).toBeDisabled();
    await page.getByText("Efficient", { exact: true }).click();
    await expect
      .element(page.getByRole("textbox", { name: "Efficient context limit" }))
      .not.toBeInTheDocument();
    expect(policy.save).not.toHaveBeenCalled();
  });

  it("enters edit mode when clicking the Efficient row label and keeps the popover open on Escape", async () => {
    using fixture = setup();
    await using _screen = await act(async () => render(<PopoverHarness fixture={fixture} />));

    await page.getByText("Efficient", { exact: true }).click();

    const input = page.getByRole("textbox", { name: "Efficient context limit" });
    await expect.element(input).toBeVisible();
    await expect.element(input).toHaveFocus();

    await userEvent.fill(input, "250k");
    await userEvent.keyboard("{Escape}");

    const originalButton = page.getByRole("button", {
      name: "Edit efficient context limit (180k)",
    });
    await expect.element(originalButton).toBeVisible();
    expect(policy.save).not.toHaveBeenCalled();
  });
});
