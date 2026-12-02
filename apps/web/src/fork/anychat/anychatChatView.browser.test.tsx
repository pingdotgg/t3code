import { createMemoryHistory } from "@tanstack/react-router";
import type { AnychatStatus } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";

import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

const CHAT_THREAD = "chat";
const STATUS: AnychatStatus = { enabled: true, project: "t3" };

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);
// The fake environment has no thread tags; the thread named "chat" stands for a tagged one.
vi.mock(import("@t3tools/contracts"), async (original) => ({
  ...(await original()),
  isAnychatThread: (thread) => (thread as { id?: string } | null | undefined)?.id === CHAT_THREAD,
}));
vi.mock(import("./anychatConnection"), async (original) => ({
  ...(await original()),
  useAnychatStatus: () => STATUS,
  readAnychatStatus: async () => STATUS,
  anychatAccess: async () => ({
    httpBase: `${window.location.origin}/api/anychat`,
    wsBase: "",
    query: {},
    credentials: true,
  }),
}));

class SilentEventSource {
  readyState = 1;
  addEventListener() {}
  close() {}
}

it("shows a Chat thread from anychat under T3's own composer, which sends there", async () => {
  using _environment = installFakeEnvironment([threadWithHistory(CHAT_THREAD, 1)], {
    acceptCommands: true,
  });
  const environmentFetch = globalThis.fetch;
  const posted: Array<unknown> = [];
  vi.stubGlobal("EventSource", SilentEventSource);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes("/api/anychat/v1/")) return environmentFetch(input, init);
    if (init?.method === "POST") posted.push(JSON.parse(String(init.body)));
    return Response.json({
      thread: { key: CHAT_THREAD, title: "Chat", status: "open", busy: false },
      messages: [{ id: "a1", role: "agent", text: "Hello from anychat", ts: "1" }],
    });
  });
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${CHAT_THREAD}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByText("Hello from anychat")).toBeVisible();
  // T3's own history for the thread is not shown.
  expect(document.body.textContent).not.toContain("Answer 0 for chat.");

  const commandsBefore = dispatchedCommands().length;
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(posted).toEqual([{ text: "Ship it", session_id: CHAT_THREAD }]));
  expect(
    dispatchedCommands()
      .slice(commandsBefore)
      .filter((command) => command.type === "message.dispatch"),
  ).toEqual([]);
});
