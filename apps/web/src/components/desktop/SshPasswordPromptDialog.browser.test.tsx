import type { DesktopSshPasswordPromptRequest } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { SshPasswordPromptDialog, startSshPasswordPromptQueue } from "./SshPasswordPromptDialog";

function stubPromptBridge() {
  const listeners: Array<(request: DesktopSshPasswordPromptRequest) => void> = [];
  const settledListeners: Array<(requestId: string) => void> = [];
  const openedRequestIds = new Set<string>();
  const resolveSshPasswordPrompt = vi.fn(
    async (_requestId: string, _password: string | null) => undefined,
  );
  const bridge = stubGlobal("desktopBridge", {
    onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    onSshPasswordPromptSettled: (listener: (requestId: string) => void) => {
      settledListeners.push(listener);
      return () => settledListeners.splice(settledListeners.indexOf(listener), 1);
    },
    resolveSshPasswordPrompt,
  });
  const settle = (requestId: string) => {
    openedRequestIds.delete(requestId);
    for (const listener of settledListeners) listener(requestId);
  };
  return {
    resolveSshPasswordPrompt,
    prompt: (
      requestId: string,
      destination: string,
      overrides: Partial<DesktopSshPasswordPromptRequest> = {},
    ) => {
      openedRequestIds.add(requestId);
      for (const listener of listeners) {
        listener({
          requestId,
          destination,
          username: "julius",
          prompt: `julius@${destination}'s password:`,
          expiresAt: "2999-01-01T00:00:00.000Z",
          ...overrides,
        });
      }
    },
    settle,
    [Symbol.dispose]: () => {
      for (const requestId of openedRequestIds) settle(requestId);
      bridge[Symbol.dispose]();
    },
  };
}

it("drops a prompt the desktop ended, whether it is on screen or still waiting", async () => {
  using bridge = stubPromptBridge();
  const stopQueue = startSshPasswordPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using screen = await render(<SshPasswordPromptDialog />);

  bridge.prompt("ssh-1", "first-host");
  bridge.prompt("ssh-1", "first-host");
  bridge.prompt("ssh-2", "second-host");
  bridge.prompt("ssh-3", "third-host");
  await expect.element(screen.getByText("julius@first-host")).toBeVisible();

  // ssh-2 ended while it waited behind ssh-1, and ssh-1 ended on screen.
  bridge.settle("ssh-2");
  bridge.settle("ssh-1");
  await expect.element(screen.getByText("julius@third-host")).toBeVisible();

  bridge.settle("ssh-3");
  await expect.element(screen.getByText("SSH verification required")).not.toBeInTheDocument();
});

it("renders hardware security key notice mode without input or Continue, supports Cancel, and auto-dismisses on settle", async () => {
  using bridge = stubPromptBridge();
  const stopQueue = startSshPasswordPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using _screen = await render(<SshPasswordPromptDialog />);

  const touchPrompt =
    "Confirm user presence for key ED25519-SK SHA256:exampleTestKeyFingerprint000000000000000000";
  bridge.prompt("ssh-notice-1", "prod.example.com", {
    kind: "notice",
    cacheable: false,
    prompt: touchPrompt,
  });

  await expect.element(page.getByText("Touch your security key")).toBeVisible();
  await expect.element(page.getByText("julius@prod.example.com")).toBeVisible();
  await expect.element(page.getByText(touchPrompt)).toBeVisible();
  await expect
    .element(page.getByText("Waiting for hardware security key confirmation…"))
    .toBeVisible();
  expect(document.querySelector('input[name="ssh-password"]')).toBeNull();
  await expect.element(page.getByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  const cancelButton = page.getByRole("button", { name: "Cancel" });
  await expect.element(cancelButton).toBeVisible();
  await expect.element(cancelButton).toHaveFocus();

  await userEvent.click(cancelButton);
  expect(bridge.resolveSshPasswordPrompt).toHaveBeenCalledWith("ssh-notice-1", null);
  await expect.element(page.getByText("Touch your security key")).not.toBeInTheDocument();

  bridge.prompt("ssh-notice-2", "prod.example.com", {
    kind: "notice",
    cacheable: false,
    prompt: touchPrompt,
  });
  await expect.element(page.getByText("Touch your security key")).toBeVisible();

  bridge.settle("ssh-notice-2");
  await expect.element(page.getByText("Touch your security key")).not.toBeInTheDocument();
  expect(bridge.resolveSshPasswordPrompt).toHaveBeenCalledTimes(1);
});

it("renders one-time non-cached copy when cacheable is false on secret prompts", async () => {
  using bridge = stubPromptBridge();
  const stopQueue = startSshPasswordPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using _screen = await render(<SshPasswordPromptDialog />);

  const pinPrompt = "Enter PIN for ED25519-SK key /Users/julius/.ssh/id_ed25519_sk_rk: ";
  bridge.prompt("ssh-pin-1", "prod.example.com", {
    kind: "secret",
    cacheable: false,
    prompt: pinPrompt,
  });

  await expect.element(page.getByText("SSH verification required")).toBeVisible();
  await expect.element(page.getByText(pinPrompt.trim())).toBeVisible();
  await expect
    .element(
      page.getByText(
        /passes your response to the local SSH process once and does not keep it in memory or write it to disk/,
      ),
    )
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "This response is used once for this prompt and is not cached for future connections.",
      ),
    )
    .toBeVisible();
  expect(document.querySelector('input[name="ssh-password"]')).not.toBeNull();
  await expect.element(page.getByRole("button", { name: "Continue" })).toBeVisible();

  bridge.settle("ssh-pin-1");
});

it("keeps cached secret copy when cacheable is true or omitted", async () => {
  using bridge = stubPromptBridge();
  const stopQueue = startSshPasswordPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using _screen = await render(<SshPasswordPromptDialog />);

  bridge.prompt("ssh-cached-true", "prod.example.com", {
    kind: "secret",
    cacheable: true,
    prompt: "Enter passphrase for key '/Users/julius/.ssh/id_ed25519': ",
  });

  await expect.element(page.getByText("SSH verification required")).toBeVisible();
  await expect.element(page.getByText(/keeps it in memory to reuse for this host/)).toBeVisible();
  await expect
    .element(
      page.getByText(
        "SSH keys may replace a password, but your server can still require a verification code.",
      ),
    )
    .toBeVisible();

  bridge.settle("ssh-cached-true");

  bridge.prompt("ssh-cached-omitted", "prod.example.com");
  await expect.element(page.getByText(/keeps it in memory to reuse for this host/)).toBeVisible();

  bridge.settle("ssh-cached-omitted");
});
