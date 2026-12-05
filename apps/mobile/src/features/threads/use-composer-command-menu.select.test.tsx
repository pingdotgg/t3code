import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
  useThreadSearch: () => undefined,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: () => null,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));

import { useComposerCommandMenu } from "./use-composer-command-menu";

it.each(["/mod", "@mod"])(
  "%s clears only its trigger and opens the model picker",
  async (trigger) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const onChangeDraftMessage = vi.fn();
    const onOpenModelPicker = vi.fn();
    function Probe() {
      const menu = useComposerCommandMenu({
        draftMessage: "fix this " + trigger,
        ownerKey: "draft",
        environmentId: null,
        projectCwd: null,
        selectedProviderStatus: null,
        hasThread: true,
        hasCompactableConversation: false,
        onChangeDraftMessage,
        onOpenModelPicker,
      });
      const model = menu.items.find((item) => item.id === "cmd:model");
      return model ? <button onClick={() => menu.onSelect(model)}>/model</button> : null;
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    const model = container.querySelector("button");
    expect(model).not.toBeNull();
    await act(async () => model?.click());

    expect(onOpenModelPicker).toHaveBeenCalledOnce();
    expect(onChangeDraftMessage).toHaveBeenCalledWith("fix this ");
    act(() => root.unmount());
  },
);
