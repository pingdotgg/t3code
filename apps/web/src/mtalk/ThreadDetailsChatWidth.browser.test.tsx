import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ChatCanvas } from "../components/chat/ChatCanvas";
import { createChatCanvasStore } from "../components/chat/canvasStore";
import { getClientSettings, updateClientSettings } from "../hooks/useSettings";
import { ThreadDetailsChatWidth } from "./ThreadDetailsChatWidth";
import { useThreadChatWidthStore } from "./threadChatWidthStore";

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

function resetChatWidthState(): Disposable {
  const previous = getClientSettings();
  updateClientSettings({
    chatWidth: DEFAULT_CLIENT_SETTINGS.chatWidth,
    chatCustomWidthRem: DEFAULT_CLIENT_SETTINGS.chatCustomWidthRem,
    fontSizeInterface: DEFAULT_CLIENT_SETTINGS.fontSizeInterface,
  });
  useThreadChatWidthStore.setState({ overridesByThreadKey: {} });
  return {
    [Symbol.dispose]() {
      updateClientSettings({
        chatWidth: previous.chatWidth,
        chatCustomWidthRem: previous.chatCustomWidthRem,
        fontSizeInterface: previous.fontSizeInterface,
      });
      useThreadChatWidthStore.setState({ overridesByThreadKey: {} });
    },
  };
}

describe("ThreadDetailsChatWidth", () => {
  it("inherits the app default, lets the user pick Custom with a slider, and saves or resets", async () => {
    using _reset = resetChatWidthState();
    await using screen = await render(<ThreadDetailsChatWidth threadRef={threadRef} />);

    const trigger = screen.getByRole("button", { name: /Chat width: Comfortable/i });
    await expect.element(trigger).toBeVisible();
    await expect
      .element(screen.getByRole("slider", { name: "Custom chat width" }))
      .not.toBeInTheDocument();

    // Open menu and pick Custom.
    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: "Custom" }));

    const slider = screen.getByRole("slider", { name: "Custom chat width" });
    await expect.element(slider).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Set as default" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Reset" })).toBeVisible();

    // Drag slider to 84rem and verify it updates the per-thread override without touching the app default.
    const sliderEl = slider.element() as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(sliderEl, "84");
    sliderEl.dispatchEvent(new Event("input", { bubbles: true }));
    sliderEl.dispatchEvent(new Event("change", { bubbles: true }));

    expect(getClientSettings().chatWidth).toBe("comfortable");
    const override = Object.values(useThreadChatWidthStore.getState().overridesByThreadKey)[0];
    expect(override).toEqual({ chatWidth: "custom", chatCustomWidthRem: 84 });

    // Clicking "Set as default" promotes the width to app-wide settings and clears the override.
    await userEvent.click(screen.getByRole("button", { name: "Set as default" }));
    expect(getClientSettings().chatWidth).toBe("custom");
    expect(getClientSettings().chatCustomWidthRem).toBe(84);
    expect(useThreadChatWidthStore.getState().overridesByThreadKey).toEqual({});
    await expect
      .element(screen.getByRole("button", { name: "Set as default" }))
      .not.toBeInTheDocument();

    // Switching this thread to Full overrides the new app default, and Reset returns to it.
    await userEvent.click(screen.getByRole("button", { name: /Chat width: Custom/i }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Full" }));
    await expect.element(screen.getByRole("button", { name: "Reset" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    await expect.element(screen.getByRole("button", { name: /Chat width: Custom/i })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Reset" })).not.toBeInTheDocument();
  });

  it("updates --chat-content-max-width live on ChatCanvas when dragging the slider", async () => {
    using _reset = resetChatWidthState();
    const store = createChatCanvasStore();
    await using screen = await render(
      <ChatCanvas
        store={store}
        rightPanelOpen={false}
        threadRef={threadRef}
        preview={null}
        composerOverlayElement={null}
      >
        <ThreadDetailsChatWidth threadRef={threadRef} />
      </ChatCanvas>,
    );

    const canvas = screen.container.querySelector<HTMLElement>("[data-chat-canvas]");
    expect(canvas).not.toBeNull();
    expect(canvas!.style.getPropertyValue("--chat-content-max-width")).toBe("");

    await userEvent.click(screen.getByRole("button", { name: /Chat width: Comfortable/i }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Custom" }));

    const sliderEl = screen
      .getByRole("slider", { name: "Custom chat width" })
      .element() as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(sliderEl, "80");
    sliderEl.dispatchEvent(new Event("input", { bubbles: true }));
    sliderEl.dispatchEvent(new Event("change", { bubbles: true }));

    expect(canvas!.style.getPropertyValue("--chat-content-max-width")).toBe("80rem");

    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(canvas!.style.getPropertyValue("--chat-content-max-width")).toBe("");
  });
});
