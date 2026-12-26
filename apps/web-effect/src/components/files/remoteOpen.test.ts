import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";

import { isClientHostEnvironment } from "./remoteOpen.ts";

const local = EnvironmentId.make("local");
const primary = (httpBaseUrl: string) =>
  new PrimaryConnectionTarget({
    environmentId: local,
    label: "Local",
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
  });

it("treats an attachment's environment on this machine as local, as apps/web (#49470)", () => {
  const browser = { environmentId: local, hostEnvironmentId: null, isDesktopRenderer: false };
  assert.isTrue(isClientHostEnvironment({ ...browser, target: primary("http://127.0.0.1:3773") }));
  assert.isTrue(isClientHostEnvironment({ ...browser, target: primary("http://[::1]:3773") }));
  assert.isFalse(
    isClientHostEnvironment({ ...browser, target: primary("https://studio.tailnet.ts.net") }),
  );
  // The desktop's own environment, and its primary at a WSL2 NAT address.
  assert.isTrue(
    isClientHostEnvironment({
      environmentId: local,
      hostEnvironmentId: local,
      isDesktopRenderer: true,
      target: null,
    }),
  );
  assert.isTrue(
    isClientHostEnvironment({
      environmentId: local,
      hostEnvironmentId: null,
      isDesktopRenderer: true,
      target: primary("http://172.20.0.5:3773"),
    }),
  );
  // A saved machine reached by bearer token runs elsewhere.
  assert.isFalse(
    isClientHostEnvironment({
      ...browser,
      target: new BearerConnectionTarget({
        environmentId: local,
        label: "Studio",
        connectionId: "studio",
      }),
    }),
  );
});
