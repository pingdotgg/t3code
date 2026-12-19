import { HostPressureDismissals } from "@t3tools/client-runtime/host-pressure-dismissals";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { connectOnboardingOptOut } from "../components/cloud/cloudConnectionCommands.ts";
import { storedRemoteOpenHintSeen } from "../components/files/remoteOpen.ts";
import { storedPromptLinkOpener } from "../components/promptLinks/hostedPromptLink.ts";
import { storedAtomSnapshot } from "../lib/storage.ts";
import { analyticsDevice } from "./connection/platform.ts";
import { savedResult } from "./desktop/UpdateEverything.ts";
import { storedDismissed, storedSent } from "./GitHubStarPrompt.ts";
import { dismissal } from "./PermissionUpdateNotices.ts";

// Values exactly as apps/web's writers store them (useLocalStorage encodes through the Schema's
// JSON form; the device id and the hint are its own raw writes).
const APPS_WEB_VALUES: Readonly<Record<string, string>> = {
  "t3code:analytics-device-id": "5f0c6c1e-0000-4000-8000-000000000001",
  "t3code:connect-onboarding-opt-out:v1": JSON.stringify({ optOutAccounts: ["user_1"] }),
  "t3code:github-star-prompt:sent": "4",
  "t3code:github-star-prompt:dismissed": "true",
  "t3code:host-pressure-dismissals": JSON.stringify([
    { environmentId: "studio", kind: "memory", since: 1_700, until: null },
  ]),
  "t3code:permission-update:v1:studio": "true",
  "t3code:prompt-link-opener": JSON.stringify("browser"),
  "t3code:remote-open-hint-seen": "true",
  "t3code:update-everything-result:v1": JSON.stringify({
    savedAt: 1_000,
    localVersion: "0.9.0",
    updatedServers: 1,
    updatedProviders: 2,
    failures: [],
    handedOff: [
      {
        environmentId: "studio",
        label: "Studio",
        targetVersion: "0.9.0",
        startedAt: 900,
        updateId: "update-1",
      },
    ],
  }),
};

const seeded = Effect.acquireRelease(
  Effect.sync(() => {
    for (const [key, value] of Object.entries(APPS_WEB_VALUES)) {
      window.localStorage.setItem(key, value);
    }
  }),
  () =>
    Effect.sync(() => {
      for (const key of Object.keys(APPS_WEB_VALUES)) window.localStorage.removeItem(key);
    }),
);

it.live("dismissals, counts and choices apps/web saved read the same after the switch", () =>
  Effect.gen(function* () {
    yield* seeded;
    assert.deepStrictEqual(
      yield* analyticsDevice.id,
      Option.some("5f0c6c1e-0000-4000-8000-000000000001"),
    );
    assert.deepStrictEqual(
      connectOnboardingOptOut.read(),
      Option.some({ optOutAccounts: ["user_1"] }),
    );
    assert.deepStrictEqual(storedSent.read(), Option.some(4));
    assert.deepStrictEqual(storedDismissed.read(), Option.some(true));
    assert.deepStrictEqual(
      storedAtomSnapshot("t3code:host-pressure-dismissals", HostPressureDismissals, () => [])(),
      [{ environmentId: "studio", kind: "memory", since: 1_700, until: null }],
    );
    assert.deepStrictEqual(dismissal(EnvironmentId.make("studio")).read(), Option.some(true));
    assert.deepStrictEqual(storedPromptLinkOpener.read(), Option.some("browser"));
    assert.deepStrictEqual(storedRemoteOpenHintSeen.read(), Option.some(true));
    const result = Option.getOrThrow(savedResult.read());
    assert.strictEqual(result.updatedProviders, 2);
    assert.deepStrictEqual(
      result.handedOff?.map((server) => [server.environmentId, server.targetVersion]),
      [["studio", "0.9.0"]],
    );
  }).pipe(Effect.scoped),
);
