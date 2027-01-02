import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({ hideToast: vi.fn() }));
vi.mock("app-t3uikit", () => ({
  T3UIKit: class {
    showToast() {}
    hideToast() {
      native.hideToast();
    }
  },
}));
vi.mock("../../platform/native.ts", () => ({ copyText: async () => {} }));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));

import { showToast } from "../../ui/uikit.ts";
import { showThreadUndoNotice } from "./threadUndoNotice.ts";

describe("showThreadUndoNotice", () => {
  afterEach(() => {
    vi.useRealTimers();
    native.hideToast.mockClear();
  });

  it("expiry does not hide a newer unrelated toast", () => {
    vi.useFakeTimers();
    showThreadUndoNotice({
      action: "Settled",
      claim: { isCurrent: () => true, finish: () => {} },
      undo: async () => {},
    });
    showToast({ message: "Copied", actionTitle: "", onAction: () => {}, onDismiss: () => {} });

    vi.advanceTimersByTime(5_000);

    expect(native.hideToast).not.toHaveBeenCalled();
  });
});
