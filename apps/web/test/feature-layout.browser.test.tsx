import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import { draftActionRelease } from "@t3tools/plugin-draft-action/release";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { ENVIRONMENT_ID, installFakeEnvironment, threadWithHistory } from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { render } from "./render";

// A separate module gives this unavailable-server scenario its own connection runtime/session.
it("keeps all federated composer controls separate when the feature backend is unavailable", async () => {
  createTestFederationHost();
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1100, 780);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const installed = await initializeFederatedFeaturePlugins(
    {
      format: 1,
      selectedReplacement: "t3/composer-layout/compact",
      plugins: [
        { enabled: true, release: composerLayoutRelease() },
        { enabled: true, release: draftActionRelease() },
      ],
    },
    {
      format: 1,
      plugins: [
        {
          enabled: true,
          release: threadContextRelease("file:///unused-node-fixture/mf-manifest.json"),
        },
      ],
    },
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("feature-context-unavailable-layout", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    // Keep the real host footer and all independently built UI contributions mounted.
    router: false,
  });
  const layout = page.getByTestId("federated-composer-layout");
  await expect.element(layout).toBeVisible();
  await expect.element(page.getByTestId("federated-composer-compact")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Insert fixture draft", exact: true }))
    .toBeVisible();
  await expect.element(page.getByTestId("federated-thread-context")).toBeDisabled();
  await expect
    .element(page.getByTestId("federated-thread-context-status"))
    .toHaveTextContent("Thread context is unavailable for this environment.");

  for (const width of [1100, 900]) {
    await page.viewport(width, 780);
    try {
      await vi.waitFor(() => {
        const footer = document.querySelector('[data-chat-composer-footer="true"]');
        const item = page.getByTestId("federated-thread-context-item").element();
        expect(footer).toBeInstanceOf(HTMLElement);
        if (!(footer instanceof HTMLElement))
          throw new Error("The host composer footer is missing.");
        const controls = [
          ...Array.from(footer.querySelectorAll("button")).filter(
            (button) =>
              !item.contains(button) &&
              button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
          ),
          item,
        ];
        expect(controls.length).toBeGreaterThanOrEqual(4);
        const bounds = controls.map((element) => ({
          label: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
          rect: element.getBoundingClientRect(),
        }));
        for (const [index, left] of bounds.entries()) {
          for (const right of bounds.slice(index + 1)) {
            const horizontalOverlap =
              Math.min(left.rect.right, right.rect.right) -
              Math.max(left.rect.left, right.rect.left);
            const verticalOverlap =
              Math.min(left.rect.bottom, right.rect.bottom) -
              Math.max(left.rect.top, right.rect.top);
            expect(
              horizontalOverlap > 1 && verticalOverlap > 1,
              `At ${width}px, ${left.label} overlaps ${right.label}: ${JSON.stringify({
                left: left.rect.toJSON(),
                right: right.rect.toJSON(),
              })}`,
            ).toBe(false);
          }
        }
        const footerBounds = footer.getBoundingClientRect();
        const itemBounds = item.getBoundingClientRect();
        expect(itemBounds.left, `Feature item left edge at ${width}px`).toBeGreaterThanOrEqual(
          footerBounds.left - 1,
        );
        expect(itemBounds.right, `Feature item right edge at ${width}px`).toBeLessThanOrEqual(
          footerBounds.right + 1,
        );
      });
    } finally {
      await page.screenshot({ path: `__screenshots__/feature-combined-unavailable-${width}.png` });
    }
  }
  await page.getByRole("button", { name: "Insert fixture draft", exact: true }).click();
  await expect
    .element(page.getByTestId("composer-editor"))
    .toHaveTextContent("Federated draft action");
});
