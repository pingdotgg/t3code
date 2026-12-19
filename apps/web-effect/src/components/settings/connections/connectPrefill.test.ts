import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { AppRoute } from "../../../routes.ts";
import { connectEnvironmentHref, connectPrefillOf } from "./connectPrefill.ts";

describe("connectEnvironmentHref", () => {
  it("names the machine so Environments opens Add environment for it", () => {
    const prefill = {
      environmentId: EnvironmentId.make("env-vps"),
      label: "Build VPS & co",
      host: "https://vps.example.com",
    };
    const href = connectEnvironmentHref(prefill);
    assert.isTrue(href.startsWith("/settings/connections?"));
    const route = Option.getOrThrow(AppRoute.parse(href));
    assert.deepStrictEqual(connectPrefillOf(route), prefill);
  });

  it("leaves other settings pages alone", () => {
    const route = AppRoute.SettingsSection({
      params: { section: "access" },
      search: { connect: "env-vps" },
    });
    assert.isNull(connectPrefillOf(route));
  });
});
