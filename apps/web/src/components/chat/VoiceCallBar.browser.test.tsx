import { describe, expect, it, vi } from "vite-plus/test";
import {
  INITIAL_VOICE_CALL_SNAPSHOT,
  type VoiceCallSnapshot,
} from "@t3tools/client-runtime/voice-call";

import { render } from "../../../test/render";
import { VoiceCallBar } from "./VoiceCallBar";
import { VoiceCallButton } from "./VoiceCallButton";

function renderCallBar(
  snapshot: Partial<VoiceCallSnapshot>,
  handlers?: {
    onSendNow?: () => void;
    onBargeIn?: () => void;
    onToggleMute?: () => void;
    onHangUp?: () => void;
    onDismissError?: () => void;
  },
) {
  return render(
    <VoiceCallBar
      snapshot={{ ...INITIAL_VOICE_CALL_SNAPSHOT, ...snapshot }}
      onSendNow={handlers?.onSendNow ?? vi.fn()}
      onBargeIn={handlers?.onBargeIn ?? vi.fn()}
      onToggleMute={handlers?.onToggleMute ?? vi.fn()}
      onHangUp={handlers?.onHangUp ?? vi.fn()}
      onDismissError={handlers?.onDismissError ?? vi.fn()}
    />,
  );
}

describe("VoiceCallBar and VoiceCallButton", () => {
  it("renders nothing when idle with no error", async () => {
    await using screen = await renderCallBar({});
    expect(screen.container.querySelector("[data-voice-call-bar]")).toBeNull();
  });

  it("renders listening state with transcript preview, Send, Mute, and Hang up", async () => {
    const onSendNow = vi.fn();
    const onToggleMute = vi.fn();
    const onHangUp = vi.fn();
    await using screen = await renderCallBar(
      {
        active: true,
        status: "listening",
        level: 0.42,
        transcriptPreview: "Run the unit tests",
      },
      { onSendNow, onToggleMute, onHangUp },
    );

    expect(screen.container.textContent).toContain("Listening…");
    expect(screen.container.textContent).toContain("Run the unit tests");

    const buttons = [...screen.container.querySelectorAll("button")];
    buttons.find((btn) => btn.textContent?.trim() === "Send")?.click();
    buttons.find((btn) => btn.textContent?.trim() === "Mute")?.click();
    buttons.find((btn) => btn.textContent?.trim() === "Hang up")?.click();

    expect(onSendNow).toHaveBeenCalledTimes(1);
    expect(onToggleMute).toHaveBeenCalledTimes(1);
    expect(onHangUp).toHaveBeenCalledTimes(1);
  });

  it("renders speaking state with Stop / Talk barge-in control", async () => {
    const onBargeIn = vi.fn();
    await using screen = await renderCallBar(
      {
        active: true,
        status: "speaking",
      },
      { onBargeIn },
    );

    expect(screen.container.textContent).toContain("Speaking…");
    const bargeInBtn = [...screen.container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Stop / Talk",
    );
    expect(bargeInBtn).toBeDefined();
    bargeInBtn?.click();
    expect(onBargeIn).toHaveBeenCalledTimes(1);
  });

  it("renders unavailable error state with Dismiss when call fails to start", async () => {
    const onDismissError = vi.fn();
    await using screen = await renderCallBar(
      {
        active: false,
        status: "error",
        error: "Voice input is unavailable. Configure Dictation in Settings → Voice.",
      },
      { onDismissError },
    );

    expect(screen.container.textContent).toContain("Voice call error");
    expect(screen.container.textContent).toContain("Configure Dictation in Settings → Voice.");
    const dismissBtn = [...screen.container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Dismiss",
    );
    dismissBtn?.click();
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });

  it("toggles VoiceCallButton aria-pressed and label between idle and active", async () => {
    const onToggle = vi.fn();
    await using idleScreen = await render(<VoiceCallButton active={false} onToggle={onToggle} />);
    const idleBtn = idleScreen.container.querySelector<HTMLButtonElement>(
      "[data-voice-call-button]",
    )!;
    expect(idleBtn.getAttribute("aria-label")).toBe("Call thread");
    expect(idleBtn.getAttribute("aria-pressed")).toBe("false");
    idleBtn.click();
    expect(onToggle).toHaveBeenCalledTimes(1);

    await using activeScreen = await render(<VoiceCallButton active={true} onToggle={onToggle} />);
    const activeBtn = activeScreen.container.querySelector<HTMLButtonElement>(
      "[data-voice-call-button]",
    )!;
    expect(activeBtn.getAttribute("aria-label")).toBe("Hang up voice call");
    expect(activeBtn.getAttribute("aria-pressed")).toBe("true");
  });
});
