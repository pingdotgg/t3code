import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  codexAddedNoProxy,
  WindowsProxyOverride,
  withLoopbackNoProxy,
} from "./codexProxyBypass.ts";

const LOOPBACK = "127.0.0.1,localhost,::1";

const added = (
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  override: () => string | undefined = () => undefined,
) =>
  codexAddedNoProxy(environment).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(WindowsProxyOverride, override),
  );

it.effect("adds a loopback bypass only where Codex would use a proxy", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* added("darwin", {}), { value: LOOPBACK, forSystemProxy: true });
    for (const platform of ["darwin", "linux", "win32"] as const)
      assert.deepEqual(yield* added(platform, { Http_Proxy: "http://proxy.example" }), {
        value: LOOPBACK,
        forSystemProxy: false,
      });
    assert.isUndefined(yield* added("linux", {}));
    assert.isUndefined(yield* added("win32", {}));
    assert.isUndefined(yield* added("darwin", { no_proxy: "intranet.example" }));
  }),
);

it.effect("keeps the Windows proxy exceptions that NO_PROXY replaces", () =>
  Effect.gen(function* () {
    const override = () => "*.corp.example; 127.*;<local>;";
    for (const environment of [{}, { HTTP_PROXY: "http://proxy.example" }])
      assert.deepEqual(yield* added("win32", environment, override), {
        value: `corp.example,127.*,<local>,${LOOPBACK}`,
        forSystemProxy: true,
      });
    assert.equal((yield* added("win32", {}, () => ""))?.value, LOOPBACK);
    // Unknown exceptions would be lost, so an unreadable registry changes nothing.
    assert.isUndefined(
      yield* added("win32", { HTTP_PROXY: "http://proxy.example" }, () => {
        throw new Error("unreadable");
      }),
    );
  }),
);

it("keeps a wildcard as it is and adds loopback once", () => {
  assert.equal(withLoopbackNoProxy("*"), "*");
  assert.equal(withLoopbackNoProxy(withLoopbackNoProxy("a.example")), `a.example,${LOOPBACK}`);
});
