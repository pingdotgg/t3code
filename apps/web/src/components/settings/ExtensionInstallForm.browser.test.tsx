import { RegistryContext } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  type AuthSessionState,
  EnvironmentId,
  ExtensionError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { extensionEnvironment } from "../../state/extensions";
import { filesystemEnvironment } from "../../state/filesystem";
import { environmentSession } from "../../state/session";
import { ExtensionInstallForm } from "./ExtensionInstallForm";

it("keeps the submitted folder selected until the installation settles", async () => {
  const environmentId = EnvironmentId.make("test");
  const installation = Promise.withResolvers<never>();
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using _permission = vi
    .spyOn(extensionEnvironment.install, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _session = vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(
    Atom.make(
      AsyncResult.success<AuthSessionState>({
        authenticated: true,
        auth: {
          policy: "loopback-browser",
          bootstrapMethods: [],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        },
        scopes: [AuthFilesystemReadScope],
      }),
    ),
  );
  using _listing = vi.spyOn(filesystemEnvironment, "browse").mockReturnValue(
    Atom.make(
      AsyncResult.success({
        parentPath: "/workspace",
        entries: [{ name: "other-extension", fullPath: "/workspace/other-extension" }],
      }),
    ),
  );
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <ExtensionInstallForm
        environmentId={environmentId}
        baseDirectory="/workspace/extension/"
        platform="linux"
        onInstalled={() => {}}
      />
    </RegistryContext.Provider>,
  );
  using _install = vi.spyOn(extensionEnvironment.install, "run").mockImplementation(() =>
    Effect.tryPromise({
      try: () => installation.promise,
      catch: () =>
        new ExtensionError({
          operation: "install",
          id: "fixture",
          reason: "install-failed",
          detail: "Installation failed",
        }),
    }),
  );

  await page.getByRole("button", { name: "Browse", exact: true }).click();
  const source = page.getByRole("textbox", { name: "Extension source" });
  const parent = page.getByRole("button", { name: "..", exact: true });
  const other = page.getByRole("button", { name: "other-extension", exact: true });
  await expect.element(source).toHaveValue("/workspace/extension/");

  await page.getByRole("button", { name: "Install extension", exact: true }).click();
  await expect.element(parent).toBeDisabled();
  await expect.element(other).toBeDisabled();

  await act(() => installation.reject(new Error("Installation failed")));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Extension fixture: install-failed (install). Installation failed");
  await expect.element(source).toHaveValue("/workspace/extension/");
  await other.click();
  await expect.element(source).toHaveValue("/workspace/other-extension/");
});
