import { createMemoryHistory } from "@tanstack/react-router";
import { ProviderInstanceId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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

// A ceiling below the room's runtime mode (fixtures run "full-access"). bots.send carries no mode,
// and the server holds the bots' own threads to it, so the composer's check must not strand a room.
vi.mock(import("~/state/managedPolicy"), async (original) => ({
  ...(await original()),
  useManagedPolicy: () => ({
    organization: "Acme",
    lockedSettings: [],
    limits: { maxRuntimeMode: "approval-required" },
  }),
}));

// The room's stored model is one Antigravity no longer offers. Its picker is gone, and bots.send
// never uses that model, so its send block must not strand the room either.
const ANTIGRAVITY_PROVIDER = {
  ...CODEX_PROVIDER,
  instanceId: "antigravity",
  driver: "antigravity",
  models: [{ slug: "gemini-3-pro", name: "Gemini 3 Pro", isCustom: false, capabilities: null }],
};

// Its own file: the app's shell subscription outlives a test, and it must list this thread.
it("a keeper-less room's composer says its messages go to the room's bots, and sends there whatever model and mode it stored", async () => {
  const room = threadWithHistory("bot-room:render", 1, {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "retired-model",
  });
  using _environment = installFakeEnvironment([room], {
    acceptCommands: true,
    settings: {
      workflowsEnabled: true,
      // Antigravity is off until configured.
      providerInstances: { antigravity: { driver: "antigravity", enabled: true } },
    },
    providers: [CODEX_PROVIDER, ANTIGRAVITY_PROVIDER],
  });
  const sent: Array<{ readonly text: string }> = [];
  using _send = answerRpc(WS_METHODS.botsSend, (input: { readonly text: string }) => {
    sent.push(input);
    return Effect.succeed({ runId: "run-room-1", kind: "message", posted: true });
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
  await expect.element(page.getByText("Answer 0 for bot-room:render.")).toBeVisible();

  await expect.element(page.getByText("Messages go to this room's bots")).toBeVisible();

  await userEvent.type(page.getByTestId("composer-editor"), "hello bots");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sent.map((input) => input.text)).toEqual(["hello bots"]));
});
