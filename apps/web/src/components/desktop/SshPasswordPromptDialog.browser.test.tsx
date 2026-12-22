import type { DesktopSshPasswordPromptRequest } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { SshPasswordPromptDialog, startSshPasswordPromptQueue } from "./SshPasswordPromptDialog";

function stubPromptBridge() {
  const listeners: Array<(request: DesktopSshPasswordPromptRequest) => void> = [];
  const settledListeners: Array<(requestId: string) => void> = [];
  const bridge = stubGlobal("desktopBridge", {
    onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    onSshPasswordPromptSettled: (listener: (requestId: string) => void) => {
      settledListeners.push(listener);
      return () => settledListeners.splice(settledListeners.indexOf(listener), 1);
    },
    resolveSshPasswordPrompt: async () => undefined,
  });
  return {
    prompt: (
      requestId: string,
      destination: string,
      overrides: Partial<DesktopSshPasswordPromptRequest> = {},
    ) => {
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
    settle: (requestId: string) => {
      for (const listener of settledListeners) listener(requestId);
    },
    [Symbol.dispose]: () => bridge[Symbol.dispose](),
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

it("shows a security key notice without asking for an answer, until ssh is done with it", async () => {
  using bridge = stubPromptBridge();
  const stopQueue = startSshPasswordPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using screen = await render(<SshPasswordPromptDialog />);

  bridge.prompt("ssh-1", "devbox", {
    kind: "notice",
    prompt: "Confirm user presence for key ED25519-SK SHA256:abc",
  });
  await expect
    .element(screen.getByText("Confirm user presence for key ED25519-SK SHA256:abc"))
    .toBeVisible();
  await expect.element(screen.getByText(/Touch the key to continue\./)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  expect(document.querySelector("input[name='ssh-password']")).toBeNull();

  bridge.settle("ssh-1");
  await expect.element(screen.getByText("SSH verification required")).not.toBeInTheDocument();

  bridge.prompt("ssh-2", "devbox", {
    cacheable: false,
    prompt: "Enter PIN for ED25519-SK key /home/julius/.ssh/id_ed25519_sk:",
  });
  await expect.element(screen.getByText(/once and does not keep it\./)).toBeVisible();
});
