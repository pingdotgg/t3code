import { Clerk } from "@clerk/clerk-js";
import { ClerkProvider } from "@clerk/react";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { ManagedRelayAuthProvider } from "./managedAuth";

const publishableKey = "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA";

function renderAuth(clerk: Clerk) {
  return render(
    <ClerkProvider
      publishableKey={publishableKey}
      Clerk={clerk as NonNullable<ComponentProps<typeof ClerkProvider>["Clerk"]>}
    >
      <ManagedRelayAuthProvider>{null}</ManagedRelayAuthProvider>
    </ClerkProvider>,
  );
}

it("retries a failed sign-in load when the browser stays online", async () => {
  using _timers = fakeTimers();
  const clerk = new Clerk(publishableKey);
  let attempts = 0;
  clerk.load = async () => {
    attempts++;
    throw new Error("Cannot reach Clerk");
  };
  await using screen = await renderAuth(clerk);
  expect(attempts).toBe(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(attempts).toBe(2);
  await screen.unmount();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(attempts).toBe(2);
});

it("does not retry during sign-out after a slow sign-in", async () => {
  using _timers = fakeTimers();
  const clerk = new Clerk(publishableKey);
  const load = Promise.withResolvers<void>();
  clerk.load = () => load.promise;
  clerk.__internal_reloadInitialResources = vi.fn(async () => {});
  await using _screen = await renderAuth(clerk);
  await vi.advanceTimersByTimeAsync(2_000);
  await act(async () => {
    clerk.client = { id: "client_init" } as NonNullable<Clerk["client"]>;
    clerk.session = { id: "session" } as NonNullable<Clerk["session"]>;
    Object.defineProperty(clerk, "loaded", { value: true });
    load.resolve();
  });
  // Clerk clears the local session before the server confirms the sign-out.
  clerk.session = null;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(clerk.__internal_reloadInitialResources).not.toHaveBeenCalled();
});
