import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, assert, beforeEach, it, vi } from "@effect/vitest";

import { AppRoute } from "../../routes.ts";
import { heldPromptLink } from "./hostedPromptLink.ts";

beforeEach(() => vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "nightly"));
afterEach(() => vi.unstubAllEnvs());

const held = (route: AppRoute, continuedPromptLink: string | null = null) =>
  heldPromptLink({ hostedStatic: true, route, continuedPromptLink, origin: "https://app.test" });

it("holds a prompt link on the hosted app until the user continues with it", () => {
  const link = AppRoute.NewThread({ search: { prompt: "Fix the build" } });
  const first = held(link);
  assert.strictEqual(first?.appPath, "/new?prompt=Fix+the+build");
  assert.isNull(held(link, first?.href ?? null));
});

it("leaves the app's own new-thread page and a thread without a prompt alone", () => {
  assert.isNull(
    held(
      AppRoute.NewThread({
        search: { env: EnvironmentId.make("env-1"), project: undefined },
      }),
    ),
  );
  const thread = {
    params: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("thread-1") },
  };
  assert.isNull(held(AppRoute.EnvironmentThread({ ...thread, search: {} })));
  assert.isNotNull(
    held(AppRoute.EnvironmentThread({ ...thread, search: { prompt: "Look again" } })),
  );
});
