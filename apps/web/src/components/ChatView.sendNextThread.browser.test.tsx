import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// Its own file: the app's shell subscription outlives a test, and the sidebar must list these threads.
it("Mod+Enter in an existing thread sends and opens the next thread, or a new one after the last", async () => {
  await page.viewport(1400, 900);
  const first = threadWithHistory("send-next-1", 1);
  const last = threadWithHistory("send-next-2", 1);
  using _environment = installFakeEnvironment([first, last], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();
  const sentTo = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch" ? [command.threadId] : [],
    );

  await userEvent.click(page.getByRole("textbox", { name: `Message ${first.title}`, exact: true }));
  await userEvent.keyboard("next{ControlOrMeta>}{Enter}{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${last.id}`),
  );
  expect(sentTo()).toEqual([first.id]);

  await expect.element(page.getByText(`Answer 0 for ${last.id}.`)).toBeVisible();
  await userEvent.click(page.getByRole("textbox", { name: `Message ${last.title}`, exact: true }));
  await userEvent.keyboard("done{ControlOrMeta>}{Enter}{/ControlOrMeta}");
  await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
  expect(sentTo()).toEqual([first.id, last.id]);
});
