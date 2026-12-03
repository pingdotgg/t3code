import { createMemoryHistory } from "@tanstack/react-router";
import { ProviderInstanceId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform takes seconds; importing it here
// keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  CLAUDE_PROVIDER,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const OPUS = "claude-opus-5-5";
const claudeWithOpus = {
  ...CLAUDE_PROVIDER,
  models: [
    {
      slug: OPUS,
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
        ],
      }),
    },
  ],
};

const fitsWithoutTruncation = (element: Element) => element.scrollWidth <= element.clientWidth;

it("keeps the model name and the read-only lock readable in a phone-width Jarvis composer", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  await page.viewport(430, 932);
  const thread = {
    ...threadWithHistory("jarvis-today", 1, {
      instanceId: CLAUDE,
      model: OPUS,
      options: [{ id: "effort", value: "medium" }],
    }),
    tags: ["jarvis", "jarvis:2026-12-02"],
  };
  using _environment = installFakeEnvironment([thread], { providers: [claudeWithOpus] });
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
  const readOnly = page.getByText("Read and propose", { exact: true });
  // The resting row has the width to name the mode in full.
  await vi.waitFor(() => expect(fitsWithoutTruncation(readOnly.element())).toBe(true));

  await userEvent.click(page.getByText("Ask anything..."));
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  const modelName = page.getByText("Opus 5.5", { exact: true });
  await vi.waitFor(() => {
    expect(fitsWithoutTruncation(modelName.element())).toBe(true);
    expect(readOnly.element().getBoundingClientRect().width).toBeLessThanOrEqual(1);
  });
  await expect.element(page.getByText("Medium", { exact: true })).toBeVisible();
  const lockChip = readOnly.element().parentElement!;
  expect(lockChip.querySelector("svg.lucide-lock")).not.toBeNull();
  await expect.element(lockChip).toHaveTextContent("Read and propose");

  await userEvent.hover(lockChip);
  await expect
    .element(page.getByRole("tooltip"))
    .toHaveTextContent("Jarvis can read and propose here. You confirm every action.");
});
