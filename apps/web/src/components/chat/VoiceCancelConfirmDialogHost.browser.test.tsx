// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  cancelVoiceInputWithConfirmation,
  isVoiceCancelConfirmationOpen,
} from "../../speech/voiceCancelConfirmation";
import { act, render } from "../../../test/render";
import { VoiceCancelConfirmDialogHost } from "./VoiceCancelConfirmDialogHost";

const recording = { phase: "recording", error: null, errorAction: null } as const;
const NOW = 1_800_000_000_000;

describe("voice cancel confirmation", () => {
  it("cancels short recordings straight away", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW);
    await using _screen = await render(<VoiceCancelConfirmDialogHost />);
    const cancel = vi.fn();
    cancelVoiceInputWithConfirmation({
      state: recording,
      recordingStartedAt: NOW - 4_000,
      cancel,
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(isVoiceCancelConfirmationOpen()).toBe(false);
  });

  it.each([
    { key: "{Enter}", discarded: true },
    { key: "{Escape}", discarded: false },
  ])("asks before discarding a long recording ($key)", async ({ key, discarded }) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW);
    await using _screen = await render(<VoiceCancelConfirmDialogHost />);
    const cancel = vi.fn();
    await act(() => {
      cancelVoiceInputWithConfirmation({
        state: recording,
        recordingStartedAt: NOW - 42_000,
        cancel,
      });
    });

    await expect.element(page.getByText("Discard this recording?")).toBeVisible();
    await expect.element(page.getByText(/recording for 0:42/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Discard", exact: true })).toHaveFocus();
    expect(cancel).not.toHaveBeenCalled();

    await userEvent.keyboard(key);
    await expect.poll(() => isVoiceCancelConfirmationOpen()).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(discarded ? 1 : 0);
  });
});
