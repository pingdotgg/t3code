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
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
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

const ICON = "data:image/png;base64,iVBORw0KGgo=";

it("sends a Codex plugin picked from the add menu as a mention", async () => {
  const thread = threadWithHistory("thread-add-plugin", 1);
  const provider = {
    ...CODEX_PROVIDER,
    workspaceSnapshots: [
      {
        cwd: "/workspace/render",
        checkedAt: "2026-03-17T19:12:28.000Z",
        slashCommands: [],
        skills: [],
        plugins: [
          {
            id: "chrome@openai-bundled",
            name: "chrome",
            displayName: "Chrome",
            marketplace: "OpenAI",
            description: "Control Chrome",
            iconUrl: ICON,
          },
          { id: "notes@local", name: "notes", displayName: "Notes", marketplace: "Local" },
        ],
      },
    ],
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [provider],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await page.getByRole("button", { name: "Add", exact: true }).click();
  const chrome = page.getByRole("menuitem", { name: /Chrome/ });
  const notes = page.getByRole("menuitem", { name: /Notes/ });
  await expect.element(notes).toBeVisible();
  // The icon is decorative (alt=""), so it has no img role to query by.
  expect(chrome.element().querySelector("img")?.getAttribute("src")).toBe(ICON);
  expect(notes.element().querySelector("img")).toBeNull();
  await chrome.click();

  const editor = page.getByTestId("composer-editor");
  await userEvent.type(editor, "open the docs");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().flatMap((command) =>
        command.type === "message.dispatch" ? [command.text] : [],
      ),
    ).toEqual(["[@Chrome](plugin://chrome@openai-bundled) open the docs"]),
  );
});
