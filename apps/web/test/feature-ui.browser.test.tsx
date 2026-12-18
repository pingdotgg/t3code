import { createMemoryHistory } from "@tanstack/react-router";
import {
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { FeatureClientProvider, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import {
  ComposerExtensionSurface,
  createComposerController,
  type ComposerActionButtonProps,
} from "@t3tools/plugin-api/ui";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { ComposerControl } from "~/components/chat/ComposerControl";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  publishFeaturePlugins,
  threadWithHistory,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

function FixtureActionButton(props: ComposerActionButtonProps) {
  return <ComposerControl {...props} />;
}

it("keeps a pending context read when only composer submission status changes", async () => {
  createTestFederationHost();
  const release = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const response = Promise.withResolvers<unknown>();
  const client: FeatureClient = {
    availability: () => ({ available: true }),
    invoke: async (_identity, operation) => {
      const decodeOutput = Schema.decodeUnknownSync(operation.output);
      return { ok: true, value: decodeOutput(await response.promise) };
    },
  };
  const appended: string[] = [];
  const owner = createComposerController(
    {
      environmentId: "status-environment",
      projectId: "status-project",
      threadId: "status-thread",
      draftKey: "status-draft",
      revision: 0,
      text: "Retained draft",
      attachmentCount: 1,
      canEdit: true,
      canSubmit: false,
      disabledReason: "Provider is loading",
      isRunning: false,
    },
    {
      appendText: (text) => {
        appended.push(text);
        return true;
      },
      replaceText: () => false,
      requestSubmit: () => false,
    },
  );
  using _owner = { [Symbol.dispose]: () => owner.dispose() };
  await using screen = await render(
    <FeatureClientProvider client={client}>
      <ComposerExtensionSurface
        registry={installed.registry}
        controller={owner.controller}
        ActionButton={FixtureActionButton}
      />
    </FeatureClientProvider>,
    // This exercises the emitted contribution against public controller and client boundaries.
    { router: false },
  );
  await screen.getByTestId("federated-thread-context").click();
  await act(() =>
    owner.publish({
      ...owner.controller.getSnapshot(),
      revision: 1,
      canSubmit: true,
      disabledReason: null,
      isRunning: true,
    }),
  );
  await act(() =>
    response.resolve({
      environmentId: "status-environment",
      projectId: "status-project",
      threadId: "status-thread",
      projectTitle: "Status project",
      threadTitle: "Status thread",
    }),
  );
  await expect
    .element(screen.getByTestId("federated-thread-context-status"))
    .toHaveTextContent("Thread context inserted.");
  expect(appended).toEqual(["Project: Status project\nThread: Status thread"]);
});

it("keeps a focused mobile composer's pending emitted context read alive and prevents stale edits after editing, navigation, revocation and unmount", async () => {
  createTestFederationHost();
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(414, 896);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const release = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const first = threadWithHistory("feature-context-first", 1);
  const second = threadWithHistory("feature-context-second", 1);
  const plugin = {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    available: true,
    generation: "browser-generation",
    operations: release.operations,
  };
  using _environment = installFakeEnvironment([first, second], { featurePlugins: [plugin] });
  const pending: Array<{
    readonly input: PluginOperationInput;
    readonly reply: (title: string) => void;
    finished: boolean;
  }> = [];
  using _queries = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) =>
    Effect.callback<PluginOperationResult>((resume) => {
      const request = {
        input,
        reply: (title: string) =>
          resume(
            Effect.succeed({
              requestId: input.requestId,
              value: {
                ...input.scope,
                projectTitle: "Shared project",
                threadTitle: title,
                projectLabel: "Workspace",
                threadLabel: "Conversation",
              },
            }),
          ),
        finished: false,
      };
      pending.push(request);
      return Effect.sync(() => {
        request.finished = true;
      });
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    // AppRoot owns the router and the shared connection runtime.
    router: false,
  });
  const action = page.getByTestId("federated-thread-context");
  const editor = page.getByTestId("composer-editor");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await expect.element(editor).toHaveFocus();
  await cdp().send("Input.insertText", { text: "Retained context draft" });
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toMatchTextContent(/Retained context draft/);
  await expect.element(action).toBeEnabled();
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  // Becoming disabled used to blur the editor, unmount the mobile footer and abort this RPC.
  await expect.element(action).toBeDisabled();
  await expect.element(editor).toHaveFocus();
  await expect
    .element(screen.container.querySelector<HTMLDivElement>('[data-chat-composer-footer="true"]'))
    .toBeVisible();
  expect(pending[0]!.input).toMatchObject({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation: "browser-generation",
    operationId: "thread-context",
    operationVersion: "1",
    scope: { environmentId: ENVIRONMENT_ID, threadId: first.id },
  });
  expect(pending[0]!.finished).toBe(false);
  await act(() => pending[0]!.reply("First thread"));
  await expect.element(editor).toMatchTextContent(/Retained context draft/);
  await expect
    .element(editor)
    .toMatchTextContent(/Workspace: Shared project\s*Conversation: First thread/);
  await expect
    .element(page.getByTestId("federated-thread-context-status"))
    .toHaveTextContent("Thread context inserted.");

  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " preserved edit" });
  await vi.waitFor(() => expect(pending[1]!.finished).toBe(true));
  await act(() => pending[1]!.reply("Must not overwrite an edit"));
  await expect.element(editor).toMatchTextContent(/preserved edit/);
  await expect.element(editor).not.toMatchTextContent(/Must not overwrite/);

  await expect.element(action).toBeEnabled();
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await vi.waitFor(() => expect(pending[2]!.finished).toBe(true));
  await act(() => pending[2]!.reply("Must not enter another thread"));
  await expect.element(editor).not.toMatchTextContent(/Must not enter/);
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(4));
  expect(pending[3]!.input.scope.threadId).toBe(second.id);
  await act(() => publishFeaturePlugins([]));
  await vi.waitFor(() => expect(pending[3]!.finished).toBe(true));
  await expect.element(action).toBeDisabled();
  await act(() => pending[3]!.reply("Must not survive revocation"));
  await expect.element(editor).not.toMatchTextContent(/Must not survive/);

  await act(() => publishFeaturePlugins([{ ...plugin, generation: "next-generation" }]));
  await expect.element(action).toBeEnabled();
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(5));
  expect(pending[4]!.input.generation).toBe("next-generation");
  await screen.unmount();
  await vi.waitFor(() => expect(pending[4]!.finished).toBe(true));
});
