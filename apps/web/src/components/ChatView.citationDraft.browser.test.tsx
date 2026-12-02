import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { MessageId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Its own file: after other app tests, the shell never lists the second thread, so the switch would remount the view.
it("an unsaved citation comment survives leaving the thread and coming back", async () => {
  const cited = threadWithHistory("thread-citation-cited", 1);
  const empty = threadWithHistory("thread-citation-empty", 1);
  using _environment = installFakeEnvironment([cited, empty]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const citation = {
    version: 1 as const,
    environmentId: ENVIRONMENT_ID,
    threadId: cited.id,
    messageId: MessageId.make("thread-citation-cited-assistant-0"),
    text: "Answer 0",
    start: 0,
    end: 8,
    prefix: "",
    suffix: "",
  };
  const citedRef = scopeThreadRef(ENVIRONMENT_ID, cited.id);
  useComposerDraftStore
    .getState()
    .setPrompt(citedRef, `See ${serializeAssistantCitation(citation)} `);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${cited.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  // Before the shell lists the next thread, its route remounts the view.
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(
        environmentThreadShells.quietThreadShellAtom(scopeThreadRef(ENVIRONMENT_ID, empty.id)),
      ),
    ).not.toBeNull(),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await userEvent.click(page.getByRole("button", { name: "Add comment to citation" }));
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("check this");

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${empty.id}` }));
  await expect.element(page.getByText("Answer 0 for thread-citation-empty.")).toBeVisible();
  await expect.element(page.getByText("Ask anything. @ files, $ skills, / commands")).toBeVisible();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${cited.id}` }));

  expect(useComposerDraftStore.getState().getComposerDraft(citedRef)?.prompt).toBe(
    `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "check this"))} `,
  );
  await userEvent.click(page.getByRole("button", { name: "Edit citation comment" }));
  await expect.element(comment).toHaveValue("check this");
});
