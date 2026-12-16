import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// Loading ChatView takes several seconds; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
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

// Its own file: the app's shell subscription outlives a test, and it must list both threads.
it("a keeper-less room's empty thread and placeholder speak of its bots, and other threads keep theirs", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  // Touch-only, as upstream's collapsed-composer test does, so a phone width collapses it.
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    query === "(any-pointer: fine)" || query === "(pointer: coarse)"
      ? ({
          matches: query === "(pointer: coarse)",
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        } as MediaQueryList)
      : realMatchMedia(query),
  );
  await page.viewport(1280, 900);
  const room = threadWithHistory("bot-room:copy", 0);
  const other = threadWithHistory("thread-copy", 0);
  using _environment = installFakeEnvironment([room, other], {
    acceptCommands: true,
    settings: { workflowsEnabled: true },
  });
  using _bots = answerRpc(WS_METHODS.botsList, () =>
    Effect.succeed({
      project: "/workspace/render",
      projectTag: "project:render",
      workflowsEnabled: true,
      botWorkflowRegistered: true,
      roomWorkflowRegistered: true,
      room: { threadId: ThreadId.make(room.id), keeper: false },
      roomClaimedBy: null,
      day: "2026-12-10",
      bots: [],
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${room.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByText("Messages here go to this room's bots.")).toBeVisible();
  await expect.element(page.getByText("Message the room's bots")).toBeVisible();
  await expect.element(page.getByText(/^Ask anything/)).not.toBeInTheDocument();

  // A touch-only phone's composer collapses while empty, with a placeholder of its own.
  await page.viewport(390, 844);
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Message the room's bots");
  await page.viewport(1280, 900);

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Send a message to start the conversation.")).toBeVisible();
  await expect.element(page.getByText(/^Ask anything/)).toBeVisible();
  await expect
    .element(page.getByText("Messages here go to this room's bots."))
    .not.toBeInTheDocument();
});
