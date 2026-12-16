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
  CODEX_PROVIDER,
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

const SIGNED_OUT_CODEX = {
  ...CODEX_PROVIDER,
  status: "error",
  auth: { status: "unauthenticated" },
};

// Its own file: the app's shell subscription outlives a test, and it must list both threads.
it("a keeper-less room shows no provider sign-in banner, as no agent answers there; other threads keep it", async () => {
  const room = threadWithHistory("bot-room:banner", 1);
  const other = threadWithHistory("thread-banner", 1);
  using _environment = installFakeEnvironment([room, other], {
    acceptCommands: true,
    settings: { workflowsEnabled: true },
    providers: [SIGNED_OUT_CODEX],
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
      day: "2026-12-11",
      bots: [],
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${other.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const signInBanner = () => page.getByText(/is not signed in on|is unauthenticated/);

  // The ordinary thread first, so the provider's status has loaded before the room is checked.
  await expect.element(page.getByText("Answer 0 for thread-banner.")).toBeVisible();
  await expect.element(signInBanner()).toBeVisible();

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${room.id}` });
  await expect.element(page.getByText("Answer 0 for bot-room:banner.")).toBeVisible();
  await expect.element(page.getByText("Messages go to this room's bots")).toBeVisible();
  await expect.element(signInBanner()).not.toBeInTheDocument();
});
