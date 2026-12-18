import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  ComposerExtensionSurface,
  createComposerController,
  useComposerController,
  type ComposerActionButtonProps,
  type ComposerSurfaceProps,
} from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import * as Effect from "effect/Effect";
import { Suspense, lazy, type ComponentType } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import { draftActionRelease } from "@t3tools/plugin-draft-action/release";
import { AppRoot } from "~/AppRoot";
// Transform the real composer before the test's timeout starts.
import "~/components/ChatView";
import { ComposerControl } from "~/components/chat/ComposerControl";
import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "composer-ui-image", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/composer-ui-image", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]() {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

function SuspenseActionButton(props: ComposerActionButtonProps) {
  return <ComposerControl {...props} />;
}

function ResolvedComposerFooter({ Original }: ComposerSurfaceProps) {
  const { snapshot } = useComposerController();
  return (
    <div data-testid="resolved-composer-footer">
      {snapshot.text}
      <Original />
    </div>
  );
}

it("contains a suspended contribution and resumes it against the retained composer controller", async () => {
  const pending = Promise.withResolvers<{ default: ComponentType<ComposerSurfaceProps> }>();
  const LazyFooter = lazy(() => pending.promise);
  const Footer = (props: ComposerSurfaceProps) => <LazyFooter {...props} />;
  const release: UiPluginRelease = {
    ...composerLayoutRelease(),
    contributions: [
      { localId: "pending", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
    ],
  };
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release }],
    selectedReplacement: `${release.pluginId}/pending`,
  });
  registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [{ localId: "pending", kind: "replacement", Component: Footer }],
    },
  });
  const owner = createComposerController(
    {
      environmentId: "suspense-environment",
      projectId: "project-a",
      threadId: "suspense-thread",
      draftKey: "suspense-draft",
      revision: 0,
      text: "Retained draft",
      attachmentCount: 1,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
    },
    { appendText: () => false, replaceText: () => false, requestSubmit: () => false },
  );
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      registry.dispose();
    },
  };
  await using screen = await render(
    <Suspense fallback={<div data-testid="outer-loading">Loading application</div>}>
      <ComposerControl onClick={() => {}}>Host Send</ComposerControl>
      <ComposerExtensionSurface
        registry={registry}
        controller={owner.controller}
        ActionButton={SuspenseActionButton}
      >
        <span data-testid="retained-host-controls">Host controls</span>
      </ComposerExtensionSurface>
    </Suspense>,
    // The public composition boundary needs no router or application connection.
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "Host Send" })).toBeVisible();
  await expect.element(screen.getByTestId("retained-host-controls")).toBeVisible();
  await expect.element(screen.getByTestId("outer-loading")).not.toBeInTheDocument();
  await act(() =>
    owner.publish({ ...owner.controller.getSnapshot(), text: "Edited while waiting", revision: 1 }),
  );
  await act(() => pending.resolve({ default: ResolvedComposerFooter }));
  await expect
    .element(screen.getByTestId("resolved-composer-footer"))
    .toMatchTextContent(/^Edited while waiting/);
  await expect.element(screen.getByTestId("retained-host-controls")).toBeVisible();
});

it("composes independent UI artifacts around the real composer without replacing its draft or send owner", async () => {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    selectedReplacement: "t3/composer-layout/compact",
    plugins: [
      { enabled: true, release: composerLayoutRelease() },
      { enabled: true, release: draftActionRelease() },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("composer-federation", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const layout = page.getByTestId("federated-composer-layout");
  await expect.element(layout).toBeVisible();
  await expect.element(page.getByTestId("federated-composer-compact")).toBeVisible();
  expect(getComputedStyle(layout.element()).display).toBe("inline-flex");
  await page.getByRole("button", { name: "Insert fixture draft", exact: true }).click();
  await expect.element(editor).toHaveTextContent("Federated draft action");
  await expect
    .element(page.getByTestId("federated-composer-summary"))
    .toHaveTextContent("22 characters · 0 attachments");

  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " [fixture-block]" });
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  const validation = page.getByText("Remove [fixture-block] before sending this fixture draft.", {
    exact: true,
  });
  await expect.element(validation).toBeVisible();
  const messages = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");
  expect(messages()).toHaveLength(0);
  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " keyboard" });
  await expect.element(editor).toHaveTextContent("Federated draft action [fixture-block] keyboard");
  await expect.element(validation).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);
  await expect.element(editor).toMatchTextContent(/\[fixture-block\]/);

  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await cdp().send("Input.insertText", { text: "Retained draft" });
  await expect.element(editor).toHaveTextContent("Retained draft");
  using _uploads = acceptAttachmentUploads();
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    ),
    (char) => char.charCodeAt(0),
  );
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([bytes], "retained.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "retained.png" })).toBeVisible();
  await expect
    .element(page.getByTestId("federated-composer-summary"))
    .toMatchTextContent(/^\d+ characters · 1 attachments$/);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " [fixture-crash] [fixture-block]" });
  await expect.element(layout).not.toBeInTheDocument();
  await expect
    .element(editor)
    .toMatchTextContent(/Retained draft[\s\S]*\[fixture-crash\] \[fixture-block\]/);
  await expect.element(page.getByRole("img", { name: "retained.png" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Insert fixture draft", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);

  // Focus the editor itself; clicking its center can open the inline image preview.
  await act(() => editor.element().focus());
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await cdp().send("Input.insertText", { text: "Approved federated draft" });
  await page.getByRole("button", { name: "Remove retained.png", exact: true }).click();
  await expect.element(page.getByRole("img", { name: "retained.png" })).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Approved federated draft");
  await expect.element(validation).not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(messages()).toHaveLength(1));
  expect(messages()[0]).toMatchObject({ text: "Approved federated draft", attachments: [] });
});
