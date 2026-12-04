import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

const clerkMock = vi.hoisted(() => ({
  status: "ready" as "ready" | "error",
  user: null as { readonly id: string } | null,
  openSignIn: vi.fn((props?: { getContainer?: () => HTMLElement | null }) => {
    const container = props?.getContainer?.();
    if (container) {
      const modal = document.createElement("div");
      modal.className = "cl-modalBackdrop";
      container.appendChild(modal);
    }
  }),
}));

vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  useClerk: (() => clerkMock) as never,
}));

import {
  closeConnectPhone,
  connectPhoneDialogAtom,
  consumePhoneSignInForOnboarding,
  pauseConnectPhoneForSignIn,
} from "../../cloud/phoneConnectFlow";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useT3ConnectAuthPrompt } from "./useT3ConnectAuthPrompt";

const studioId = EnvironmentId.make("env_studio_cancel");

function Harness() {
  const { openAuthPromptForPhoneSetup } = useT3ConnectAuthPrompt();
  return (
    <button
      type="button"
      onClick={() => {
        pauseConnectPhoneForSignIn({
          requestedEnvironmentId: studioId,
          explicitSelection: true,
          previousAccountId: null,
        });
        openAuthPromptForPhoneSetup();
      }}
    >
      Start sign-in
    </button>
  );
}

it("restores phone setup and clears return intent when the Clerk sign-in modal is dismissed", async () => {
  closeConnectPhone();
  clerkMock.status = "ready";
  clerkMock.user = null;
  clerkMock.openSignIn.mockClear();

  await using screen = await render(<Harness />);

  await act(async () => {
    (screen.container.querySelector("button") as HTMLButtonElement).click();
  });

  expect(clerkMock.openSignIn).toHaveBeenCalledOnce();
  expect(appAtomRegistry.get(connectPhoneDialogAtom)).toEqual({
    kind: "awaiting-sign-in",
    requestedEnvironmentId: studioId,
    explicitSelection: true,
    previousAccountId: null,
  });

  // Simulate closing Clerk's modal without completing sign-in.
  const container = clerkMock.openSignIn.mock.calls[0]?.[0]?.getContainer?.();
  expect(container).toBeInstanceOf(HTMLDivElement);
  await act(async () => {
    container!.replaceChildren();
  });

  await vi.waitFor(() =>
    expect(appAtomRegistry.get(connectPhoneDialogAtom)).toEqual({
      kind: "open",
      requestedEnvironmentId: studioId,
      explicitSelection: true,
    }),
  );
  // Pending return intent was cleared so a later unrelated sign-in does not trigger phone setup.
  expect(consumePhoneSignInForOnboarding()).toBe(false);
  expect(window.sessionStorage.getItem("t3code:phone-connect-return:v1")).toBeNull();
});

it("keeps paused return armed when the modal closes because sign-in succeeded", async () => {
  closeConnectPhone();
  clerkMock.status = "ready";
  clerkMock.user = null;
  clerkMock.openSignIn.mockClear();

  await using screen = await render(<Harness />);
  using _timers = fakeTimers();

  await act(async () => {
    (screen.container.querySelector("button") as HTMLButtonElement).click();
  });

  const container = clerkMock.openSignIn.mock.calls[0]?.[0]?.getContainer?.();
  expect(container).toBeInstanceOf(HTMLDivElement);
  await act(async () => {
    clerkMock.user = { id: "user_signed_in" };
    container!.replaceChildren();
  });

  // MutationObserver fires in a microtask and schedules the 0ms dismissal timer.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(container!.isConnected).toBe(false);
  expect(appAtomRegistry.get(connectPhoneDialogAtom)?.kind).toBe("awaiting-sign-in");
  expect(consumePhoneSignInForOnboarding()).toBe(true);
});
