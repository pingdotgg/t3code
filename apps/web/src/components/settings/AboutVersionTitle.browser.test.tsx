import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { APP_VERSION } from "../../branding";
import { AnchoredToastProvider } from "../ui/toast";
import { AboutVersionTitle } from "./AboutVersionTitle";

const mocks = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    configAtom: Atom.make<{ mtalkBuild: { commit: string | null; builtAt: string | null } } | null>(
      null,
    ),
  };
});
vi.mock("../../state/server", async (original) => ({
  ...(await original<typeof import("../../state/server")>()),
  primaryServerConfigAtom: mocks.configAtom,
}));

it("copies the version without a notification", async () => {
  await using screen = await render(
    <AnchoredToastProvider>
      <AboutVersionTitle />
    </AnchoredToastProvider>,
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

  await screen.getByRole("button", { name: `Copy version ${APP_VERSION}` }).click();

  expect(write).toHaveBeenCalledWith(APP_VERSION);
  await expect.element(page.getByText(/^Copied!?$/)).not.toBeInTheDocument();
});

it("follows the Mac's build stamp in the local config, including source builds", async () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <AboutVersionTitle />
    </RegistryContext.Provider>,
  );
  const builtAt = "2026-12-05T12:00:00Z";
  await act(() =>
    registry.set(mocks.configAtom, { mtalkBuild: { commit: "abcdef1234567890", builtAt } }),
  );
  await expect.element(screen.getByText("abcdef123456", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText(new Date(builtAt).toLocaleString(), { exact: false }))
    .toBeVisible();
  await act(() => registry.set(mocks.configAtom, { mtalkBuild: { commit: null, builtAt: null } }));
  await expect.element(screen.getByText("dev", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("abcdef123456", { exact: true })).not.toBeInTheDocument();
});
