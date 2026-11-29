import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import {
  ENVIRONMENT_ID,
  answerRpc,
  emitShellThreadUpdate,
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

it("a viewed chat reads the project's t3.json once, through streaming and a failed session check", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const parent = threadWithHistory("t3json-parent", 1);
  const subagents = Array.from({ length: 4 }, (_, index) => ({
    ...threadWithHistory(`t3json-subagent-${index}`, 1),
    providerSubagentOf: parent.id,
  }));
  using _environment = installFakeEnvironment([parent, ...subagents]);
  const reads: string[] = [];
  using _read = answerRpc(WS_METHODS.projectsReadFile, (input: { relativePath: string }) => {
    reads.push(input.relativePath);
    return Effect.succeed({
      relativePath: input.relativePath,
      contents: '{"scripts":[]}',
      byteLength: 14,
      truncated: false,
    });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${parent.title}`, exact: true }))
    .toBeVisible();
  await vi.waitFor(() => expect(reads).toEqual(["t3.json"]));

  // The host's session check fails on the way and recovers. That is no answer about access,
  // so the thread details must not drop their read of t3.json and take it again.
  const innerFetch = globalThis.fetch;
  let sessionCheckFails = true;
  let failedChecks = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (!sessionCheckFails || url.pathname !== "/api/auth/session") return innerFetch(input, init);
    failedChecks += 1;
    return new Response("{}", { status: 500 });
  };
  using _fetch = {
    [Symbol.dispose]: () => {
      globalThis.fetch = innerFetch;
    },
  };
  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  appAtomRegistry.refresh(session);
  await vi.waitFor(() => {
    expect(failedChecks).toBeGreaterThan(0);
    expect(appAtomRegistry.get(session).waiting).toBe(false);
  });
  sessionCheckFails = false;
  appAtomRegistry.refresh(session);
  await vi.waitFor(() => {
    const result = appAtomRegistry.get(session);
    expect(AsyncResult.isSuccess(result) && !result.waiting).toBe(true);
  });

  // Subagents stream their updates meanwhile.
  for (let tick = 0; tick < 5; tick++) {
    for (const subagent of subagents) {
      await emitShellThreadUpdate(subagent, { status: tick % 2 === 0 ? "running" : "completed" });
    }
  }
  // A later update that has landed means the recovery above has been fully processed.
  await emitShellThreadUpdate(parent, { title: "Renamed after recovery" });
  await expect
    .element(page.getByRole("textbox", { name: "Message Renamed after recovery", exact: true }))
    .toBeVisible();

  expect(reads).toEqual(["t3.json"]);
});
