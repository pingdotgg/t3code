import { expect, it, vi } from "vite-plus/test";

import { ClipboardUnavailableError, writeClipboardText } from "./clipboardText.ts";

it("copies over plain http, which has no async clipboard, as apps/web (#52314, #52413)", async () => {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  const focused = document.createElement("button");
  document.body.append(focused);
  focused.focus();
  const copied: string[] = [];
  using execCommand = vi.spyOn(document, "execCommand").mockImplementation(() => {
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement) copied.push(active.value);
    return true;
  });
  try {
    await writeClipboardText("/work/docs/readme.md");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(copied).toEqual(["/work/docs/readme.md"]);
    expect(document.activeElement).toBe(focused);
    expect(document.querySelector("textarea")).toBeNull();
  } finally {
    focused.remove();
    Reflect.deleteProperty(navigator, "clipboard");
    if (original) Object.defineProperty(Navigator.prototype, "clipboard", original);
  }
});

it("rejects as unavailable when plain http also refuses the copy command, as apps/web (#52360)", async () => {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
  try {
    await expect(writeClipboardText("text")).rejects.toBeInstanceOf(ClipboardUnavailableError);
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
    if (original) Object.defineProperty(Navigator.prototype, "clipboard", original);
  }
});
