import { assert, describe, it } from "@effect/vitest";

import {
  parsePiServiceTierConfigText,
  piServiceTierFlagFromArgs,
  piServiceTierOverridesFromEntries,
  piServiceTierProviderForModel,
  resolvePiServiceTier,
} from "./serviceTier.ts";

const builtinCodex = {
  provider: "columbia-codex",
  id: "gpt-6.1-sol",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
};

describe("pi-service-tier state parsing", () => {
  it("matches account aliases only at the exact built-in endpoint", () => {
    assert.equal(piServiceTierProviderForModel(builtinCodex), "openai-codex");
    assert.isUndefined(
      piServiceTierProviderForModel({ ...builtinCodex, baseUrl: "https://proxy.example/v1" }),
    );
    assert.equal(
      piServiceTierProviderForModel({
        provider: "openai-codex",
        id: "gpt-5",
        api: "openai-codex-responses",
        baseUrl: "https://custom.example/v1",
      }),
      "openai-codex",
    );
  });

  it("merges session overrides over process defaults", () => {
    assert.equal(
      resolvePiServiceTier(
        { "openai-codex": "flex" },
        { "openai-codex": "priority" },
        builtinCodex,
      ),
      "priority",
    );
    assert.equal(resolvePiServiceTier({}, { "openai-codex": "" }, builtinCodex), "");
    assert.equal(resolvePiServiceTier({ anthropic: "priority" }, {}, builtinCodex), "");
  });

  it("uses the newest valid session entry on the active branch", () => {
    const entry = (overrides: unknown, version = 1) => ({
      customType: "pi-service-tier",
      data: { version, overrides },
    });
    assert.deepEqual(
      piServiceTierOverridesFromEntries([
        entry({ "openai-codex": "priority" }),
        entry({ openai: "flex" }, 2),
        entry({ "openai-codex": "" }),
      ]),
      { "openai-codex": "" },
    );
    assert.deepEqual(piServiceTierOverridesFromEntries([entry({ bogus: "priority" })]), {});
  });

  it("treats malformed global config as unusable, as pi-service-tier does", () => {
    assert.deepEqual(parsePiServiceTierConfigText('{"openai-codex":"priority"}'), {
      "openai-codex": "priority",
    });
    assert.deepEqual(parsePiServiceTierConfigText('{"openai-codex":"bogus"}'), {});
    assert.deepEqual(
      parsePiServiceTierConfigText('{"openai-codex":"priority","extra":"flex"}'),
      {},
    );
    assert.deepEqual(parsePiServiceTierConfigText("not json"), {});
  });

  it("parses valid process flags and rejects duplicates or unknown tiers", () => {
    assert.deepEqual(piServiceTierFlagFromArgs(["--service-tier", "openai-codex:priority"]), {
      valid: true,
      config: { "openai-codex": "priority" },
    });
    assert.deepEqual(piServiceTierFlagFromArgs(["--service-tier=off"]), {
      valid: true,
      config: {},
    });
    assert.equal(
      piServiceTierFlagFromArgs(["--service-tier=openai-codex:priority,openai-codex:flex"])?.valid,
      false,
    );
    assert.equal(piServiceTierFlagFromArgs(["--service-tier=openai-codex:bogus"])?.valid, false);
    assert.isUndefined(piServiceTierFlagFromArgs([]));
  });
});
