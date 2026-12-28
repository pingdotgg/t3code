import { createMemoryHistory } from "@tanstack/react-router";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { render } from "./render";

type AppRouter = ReturnType<typeof getRouter>;

/**
 * Boots the whole app at `path`, with onboarding done. Install the fake environment first.
 * `beforeRender` gets the loaded router, for a test that watches where the first render goes.
 * `settings` overrides the default client settings.
 */
export async function openApp(
  path: string,
  beforeRender?: (router: AppRouter) => void,
  settings: Partial<ClientSettings> = {},
) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...settings,
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  beforeRender?.(router);
  // AppRoot brings its own router.
  return { ...(await render(<AppRoot router={router} />, { router: false })), router };
}
